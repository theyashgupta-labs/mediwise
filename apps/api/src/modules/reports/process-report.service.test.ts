import Anthropic from "@anthropic-ai/sdk";
import * as engine from "@mediwise/engine";
import { Hono } from "hono";
import { randomBytes } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setImmediate, setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import sharp from "sharp";
import { beforeEach, expect, onTestFinished, test, vi } from "vitest";
import {
  AppError,
  ClaimLostError,
  ReadStoppedError,
  ToolRefusalError,
} from "../../common/errors.js";
import { pdfTrimFailureMessage, trimFailureMessage } from "../../common/problem-copy.js";
import { handleError } from "../../common/problem.js";
import { jobClaim } from "../../lib/job-claim.js";
import { keepPdfPages } from "../../lib/pdf-pages.js";
import * as pdfTools from "../../lib/poppler.js";
import type { AuthEnv } from "../../middleware/auth.js";
import { log } from "../../middleware/logger.js";
import { classificationAllowance } from "../classification/index.js";
import { episodesRoutes } from "../episodes/index.js";
import {
  addUnrecordedCall,
  extractionAllowance,
  mappingAllowance,
  type ReportPage,
  reportUsage,
  stepUsage,
  toolRequest,
} from "../extraction/index.js";
import { profilesRoutes } from "../profiles/index.js";
import { pendingSave, purgePendingSaves, stepCostCents } from "../spend/index.js";
import { studyRequest } from "../studies/index.js";
import {
  failReport,
  processReport,
  readFailureMessage,
  readReport,
} from "./process-report.service.js";
import type { updateReportStatus } from "./reports.repo.js";
import { deleteReport, deleteReportById, getReport, retryReport } from "./reports.service.js";

const { pdfPageTexts, renderPdfHeader, runPdfTool } = pdfTools;
const edge = vi.hoisted(() => ({ create: vi.fn() }));

vi.mock("../../lib/anthropic.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../lib/anthropic.js")>()),
  anthropic: { messages: { create: edge.create } },
}));

beforeEach(() => {
  edge.create.mockReset();
});

test("each row keeps the printed value and unit beside the canonical value, and HbA1c in two units is one row with the other unit in its note", async () => {
  edge.create.mockResolvedValueOnce({
    content: [
      {
        type: "tool_use",
        id: "toolu_1",
        name: "record_extraction",
        input: {
          collectedAt: "2025-03-14",
          age: 46,
          panels: [
            {
              name: "U&E",
              rows: [
                ["Creatinine", 88.4, "umol/L", "59 - 104", 1],
                ["HbA1c", 6.5, "%", null, 1],
                ["HbA1c", 48, "mmol/mol", null, 1],
              ],
            },
          ],
        },
      },
    ],
    stop_reason: "tool_use",
    usage: { input_tokens: 10, output_tokens: 10 },
  });
  edge.create.mockResolvedValue({
    content: [],
    stop_reason: "end_turn",
    usage: { input_tokens: 1, output_tokens: 1 },
  });

  const read = await readReport(
    "report-1",
    [{ text: "U&E" }],
    { dateOfBirth: "1979-04-09", sex: "female", ancestry: "unknown" },
    reportUsage(),
  );

  expect(read.markerRows).toMatchObject([
    {
      markerKey: "creatinine",
      value: 1,
      unit: "mg/dL",
      printedValue: 88.4,
      printedUnit: "umol/L",
      labRangeLow: 0.67,
      labRangeHigh: 1.18,
    },
    {
      markerKey: "hba1c",
      value: 6.5,
      unit: "%",
      printedValue: 6.5,
      printedUnit: "%",
      note: "48 mmol/mol",
    },
  ]);
  expect(read.markerRows[1]?.status).not.toBeNull();
  expect(read.output.markers.filter((m) => m.markerKey === "hba1c")).toHaveLength(1);
});

test("the AU fixture stores one HbA1c row with the mmol/mol print kept as the alternate", async () => {
  edge.create.mockResolvedValueOnce({
    content: [
      {
        type: "tool_use",
        id: "toolu_1",
        name: "record_extraction",
        input: {
          collectedAt: "2025-03-14",
          age: 52,
          panels: [
            {
              name: "Biochemistry",
              rows: [
                ["HbA1c", "6.6 H", "%", "< 6.0", 1],
                ["HbA1c", "49 H", "mmol/mol", "< 42", 1],
                ["Glucose (fasting)", "6.4 H", "mmol/L", "3.0 - 6.0", 1],
                ["Urea", 6.2, "mmol/L", "2.5 - 8.0", 1],
                ["Creatinine", 81, "umol/L", "60 - 110", 1],
                ["eGFR (CKD-EPI 2021)", ">90", "mL/min/1.73m2", "> 60", 1],
                ["Uric acid", 0.38, "mmol/L", "0.20 - 0.42", 1],
                ["Calcium", 2.38, "mmol/L", "2.10 - 2.60", 1],
                ["Cholesterol", 5.1, "mmol/L", "< 5.5", 1],
                ["HDL cholesterol", 1.1, "mmol/L", "> 1.0", 1],
                ["LDL cholesterol", 3.2, "mmol/L", "< 3.5", 1],
                ["Triglycerides", "1.9 H", "mmol/L", "< 1.5", 1],
                ["Haemoglobin", 152, "g/L", "130 - 180", 1],
                ["Ferritin", 210, "ug/L", "30 - 500", 1],
              ],
            },
          ],
        },
      },
    ],
    stop_reason: "tool_use",
    usage: { input_tokens: 10, output_tokens: 10 },
  });
  edge.create.mockResolvedValue({
    content: [],
    stop_reason: "end_turn",
    usage: { input_tokens: 1, output_tokens: 1 },
  });

  const read = await readReport(
    "report-au",
    [{ text: "Wattle Creek Pathology" }],
    { dateOfBirth: "1972-11-03", sex: "male", ancestry: "unknown" },
    reportUsage(),
  );
  const keys = read.markerRows.map((row) => row.markerKey).filter(Boolean);

  expect(read.markerRows).toHaveLength(13);
  expect(new Set(keys).size).toBe(keys.length);
  expect(read.markerRows.filter((row) => row.markerKey === "hba1c")).toEqual([
    expect.objectContaining({
      value: 6.6,
      unit: "%",
      printedValue: 6.6,
      printedUnit: "%",
      labRangeHigh: 6,
      note: "49 mmol/mol",
    }),
  ]);
});

const files = vi.hoisted(() => ({
  status: "queued",
  jobs: { latest: "done" as "done" | "running", hasUnfinished: false },
  interrupt: undefined as Error | undefined,
  rows: [] as {
    id: string;
    storagePath: string;
    mime: string;
    sha256?: string;
    pageClasses?: string[] | null;
    skipReason?: string;
  }[],
  raw: new Map<string, Buffer>(),
  downloaded: new Map<string, Buffer>(),
  read: vi.fn<(path: string) => Buffer>(),
  skipped: new Map<string, string>(),
  saveErrors: new Map<string, Error>(),
  saveError: new TypeError("Save failed"),
  known: false,
  reserved: new Set<string>(),
  staleReservation: undefined as string | undefined,
  originals: new Set<string>(),
  markOriginal: vi.fn(),
  swapResponse: vi.fn(),
  updateStatus: vi.fn<typeof updateReportStatus>(),
  queued: new Set<string>(),
  events: [] as string[],
  transfers: [] as string[],
  saved: [] as string[],
  missing: false,
  downloads: 0,
  listUserJobsLastDay: vi.fn(),
  spentCents: 0,
  earlierCents: 0,
  saveResult: vi.fn(),
  profileId: "5f0c6a8e-6c1a-4a39-9c43-2c1f7c3e2a10",
  person: {} as { dateOfBirth?: string; sex?: string; ancestry?: string },
  deleted: vi.fn(),
  near: vi.fn(),
  earlier: vi.fn(),
  later: vi.fn(),
  visits: vi.fn(),
  links: vi.fn(),
  drains: 0,
  upload: vi.fn(),
  remove: vi.fn(),
}));

vi.mock("../../db/deleted-accounts.js", () => ({ isAccountDeleted: files.deleted }));
vi.mock("../findings/findings.repo.js", () => ({
  findEarlierVisits: files.earlier,
  findVisits: files.visits,
}));
vi.mock("../links/links.repo.js", () => ({
  listNearReports: files.near,
  insertDetectedLinks: files.links,
  listLinks: async () => [],
  listReportsAfter: files.later,
  listVisitDates: async () => [],
}));

vi.mock("../episodes/episodes.repo.js", () => ({
  findOwnedEpisode: async () => ({ profileId: files.profileId }),
  deleteEpisode: async () => {},
}));

vi.mock("../profiles/profiles.repo.js", () => ({
  findProfileById: async (_owner: string, id: string) => ({ id, isSelf: false }),
  deleteProfile: async () => {},
}));

async function updateFile(
  id: string,
  row: { skipReason?: string; pageClasses?: string[] | null },
  path?: string,
) {
  files.saved.push(id);
  if (files.missing) return false;
  const error = files.saveErrors.get(id);
  if (error) throw error;
  const file = files.rows.find((entry) => entry.id === id)!;
  if (file.skipReason || (path !== undefined && file.storagePath !== path)) return false;
  Object.assign(file, row);
  if (!row.skipReason) return true;
  files.skipped.set(id, row.skipReason);
  files.events.push(row.skipReason);
  files.queued.add(file.storagePath);
  return true;
}

vi.mock("./reports.repo.js", () => ({
  listReportFiles: async () => files.rows,
  findReportById: async (_owner: string, id: string) => {
    if (id === "r" && files.status === "deleted") return undefined;
    return {
      status: id === "r" ? files.status : "failed",
      profileId: id === "other-profile-report" ? "other-profile" : files.profileId,
    };
  },
  deleteReport: async (_owner: string, id: string) => {
    if (id !== "r") return { deletedCount: 1 };
    if (files.status === "processing" && files.jobs.hasUnfinished) return { deletedCount: 0 };
    files.status = "deleted";
    return { deletedCount: 1 };
  },
  findReportStatus: async () => (files.status === "deleted" ? undefined : files.status),
  findReportSections: async () => ({
    markers: 0,
    studies: 0,
    hasCollectionDate: false,
    hasNarrative: false,
    hasScore: false,
  }),
  findReportForProcessing: async () => ({
    status: files.status,
    id: "r",
    ownerUserId: "owner",
    profileId: files.profileId,
    ...files.person,
    createdAt: new Date("2025-03-15"),
    files: files.rows,
  }),
  saveReportResult: files.saveResult,
  updateReportStatus: files.updateStatus,
  listProfileFileHashes: async () => (files.known ? ["hash"] : []),
  swapReportFile: async (
    _owner: string,
    id: string,
    oldPath: string,
    row: { storagePath: string },
  ) => {
    files.saved.push(id);
    if (files.missing) return false;
    const error = files.saveErrors.get(id);
    if (error) throw error;
    Object.assign(
      files.rows.find((file) => file.id === id)!,
      row,
    );
    files.queued.add(oldPath);
    files.reserved.delete(row.storagePath);
    await files.swapResponse();
    return true;
  },
  updateReportFile: updateFile,
  dropReportFile: (id: string, path: string) =>
    updateFile(id, { skipReason: "identity", pageClasses: null }, path),
}));

vi.mock("../spend/spend.repo.js", () => ({
  insertLostUsage: vi.fn(),
  deleteUsageEstimate: vi.fn(),
  listUserJobsLast30Days: async () => [
    { usage: null, inputTokens: 0, outputTokens: (files.spentCents + files.earlierCents) * 1000 },
  ],
  listUserQuestionsLast30Days: async () => [],
  listUserJobsLastDay: files.listUserJobsLastDay,
}));

vi.mock("../../lib/storage.js", () => ({
  download: async (path: string) => {
    files.downloads++;
    files.transfers.push(`download ${path}`);
    const data = files.read(path);
    files.downloaded.set(path, data);
    return data;
  },
  upload: async (path: string, data: Buffer, mime: string) =>
    files.upload(path, Buffer.from(data), mime),
  remove: files.remove,
}));

vi.mock("../storage-deletions/storage-deletions.repo.js", () => ({
  hasQueuedDeletion: async (path: string) =>
    files.staleReservation === path ||
    files.originals.has(path) ||
    files.reserved.has(path) ||
    files.queued.has(path),
  releaseReservation: async (path: string) => {
    if (files.reserved.delete(path)) files.queued.add(path);
  },
  queueStorageDeletion: async (path: string, { reserve = false, untrimmed = false } = {}) => {
    if (untrimmed) {
      await files.markOriginal(path);
      files.originals.add(path);
      return;
    }
    if (reserve) return files.reserved.add(path);
    files.reserved.delete(path);
    files.queued.add(path);
  },
  listRemovablePaths: async (after?: string, prefix?: string) => {
    if (after) return [];
    files.drains++;
    return [...files.queued].filter((path) => !prefix || path.startsWith(prefix));
  },
  finishDeletions: async () => {},
}));

beforeEach(() => {
  files.status = "queued";
  files.jobs = { latest: "done", hasUnfinished: false };
  files.interrupt = undefined;
  files.rows.length = 0;
  files.raw.clear();
  files.downloaded.clear();
  files.read.mockReset().mockImplementation((path) => Buffer.from(files.raw.get(path)!));
  files.saved.length = 0;
  files.missing = false;
  files.downloads = 0;
  files.spentCents = 0;
  files.earlierCents = 0;
  files.listUserJobsLastDay
    .mockReset()
    .mockImplementation(async () => [
      { usage: null, inputTokens: 0, outputTokens: files.spentCents * 1000 },
    ]);
  files.person = {};
  files.saveResult.mockReset().mockResolvedValue(true);
  files.transfers.length = 0;
  files.deleted.mockReset().mockResolvedValue(false);
  files.near.mockReset().mockResolvedValue([]);
  files.earlier.mockReset().mockResolvedValue([]);
  files.later.mockReset().mockResolvedValue([]);
  files.visits.mockReset().mockResolvedValue(new Map());
  files.links.mockClear();
  files.drains = 0;
  files.upload.mockReset();
  files.skipped.clear();
  files.saveErrors.clear();
  files.known = false;
  files.events.length = 0;
  files.reserved.clear();
  files.staleReservation = undefined;
  files.originals.clear();
  files.markOriginal.mockReset();
  files.swapResponse.mockReset();
  files.updateStatus.mockReset().mockImplementation(async (...args) => {
    const [, next, , , , checkJobs] = args;
    checkJobs?.(files.jobs);
    files.status = next;
    if (files.interrupt) throw files.interrupt;
    return "updated" as const;
  });
  files.queued.clear();
  files.remove.mockReset().mockImplementation(async () => {
    files.events.push("remove");
  });
});

test.each(["identity", "duplicate"])(
  "%s files are marked before removal and retried after a storage outage",
  async (reason) => {
    await photos([1]);
    files.known = reason === "duplicate";
    if (files.known) files.rows[0]!.sha256 = "hash";
    stubClassification(() => "identity_document");
    files.remove.mockImplementationOnce(async () => {
      files.events.push("failed");
      throw new Error("offline");
    });
    await expect(processReport("r", reportUsage())).rejects.toMatchObject({
      status: files.known ? 409 : 422,
    });
    expect(files.events).toEqual([reason, "failed", "remove"]);
    if (files.known) expect(edge.create).not.toHaveBeenCalled();
    expect(files.remove).toHaveBeenNthCalledWith(2, ["path-0"]);
  },
);

async function photos(numbers: number[]) {
  for (const [index, number] of numbers.entries()) {
    const storagePath = `path-${index}`;
    const shade = number * 20;
    const background = { r: shade, g: shade, b: shade };
    const raw = await sharp({ create: { width: 40, height: 25, channels: 3, background } })
      .jpeg()
      .toBuffer();
    files.rows.push({ id: `file-${index}`, storagePath, mime: "image/jpeg" });
    files.raw.set(storagePath, raw);
  }
}

type ToolBlock = { type: "text"; text: string } | { type: "image"; source: { data: string } };

type ToolRequest = {
  tools: [{ name: string }];
  messages: [{ content: ToolBlock[] }];
};

const extractionError = new Error("Stop at extraction");

type Classify = (photo: number) => string | Promise<string>;

async function photoNumber(data: string) {
  const pixels = await sharp(Buffer.from(data, "base64")).raw().toBuffer();
  return Math.round(pixels[0]! / 20);
}

function stubClassification(answer: Classify = () => "lab_panel") {
  const calls: number[] = [];
  const extracted: number[] = [];
  const timing = { start: Infinity, end: 0, peak: 0 };
  let active = 0;
  edge.create.mockImplementation(async ({ tools, messages }: ToolRequest) => {
    const { name } = tools[0];
    if (name === "classify_pages") {
      timing.start = Math.min(timing.start, performance.now());
      active++;
      timing.peak = Math.max(timing.peak, active);
    }
    const images: number[] = [];
    for (const block of messages[0].content) {
      if (block.type !== "image") continue;
      images.push(await photoNumber(block.source.data));
    }
    if (name === "record_extraction") {
      extracted.push(...images);
      throw extractionError;
    }
    expect(name).toBe("classify_pages");
    expect(images).toHaveLength(1);
    const photo = images[0]!;
    calls.push(photo);
    const result = await answer(photo);
    active--;
    timing.end = performance.now();
    return {
      content: [{ type: "tool_use", id: "toolu_1", name, input: { pages: [result] } }],
      stop_reason: result === "refusal" ? "refusal" : "tool_use",
      usage: { input_tokens: 100 * photo, output_tokens: 10 * photo },
    };
  });
  return { calls, extracted, timing };
}

test("a failed narrative call cannot return a fallback after claim loss", async () => {
  let live = true;
  const calls: string[] = [];
  edge.create.mockImplementation(async ({ tools }: ToolRequest) => {
    const { name } = tools[0];
    calls.push(name);
    if (name === "write_narrative") {
      live = false;
      throw new Error("Provider unavailable");
    }
    const input = {
      age: 37,
      panels: [{ name: null, rows: [["Haemoglobin", 13.5, "g/dL", null, 1]] }],
    };
    return {
      content: [{ type: "tool_use", name, input }],
      usage: { input_tokens: 7, output_tokens: 5 },
    };
  });
  const person = { dateOfBirth: "1988-01-01", sex: "female", ancestry: "unknown" } as const;
  const read = jobClaim.run(
    async () => live,
    () => readReport("r", [{ text: "Haemoglobin" }], person, reportUsage()),
  );

  await expect(read).rejects.toBeInstanceOf(ClaimLostError);
  expect(calls).toEqual(["record_extraction", "write_narrative"]);
});

test.each(["duplicate", "identity", "page classes"])(
  "a lost claim prevents the %s write and file removal",
  async (step) => {
    await photos([1]);
    files.known = step === "duplicate";
    if (files.known) files.rows[0]!.sha256 = "hash";
    let live = true;
    stubClassification(() => {
      live = false;
      return step === "identity" ? "identity_document" : "lab_panel";
    });

    const renew = async () => (files.known ? files.downloads === 0 : live);
    const read = jobClaim.run(renew, () => processReport("r", reportUsage()));

    await expect(read).rejects.toBeInstanceOf(ClaimLostError);
    expect(files.saved).toEqual([]);
    expect(files.queued.size).toBe(0);
    expect(files.remove).not.toHaveBeenCalled();
    expect(files.drains).toBe(0);
  },
);

test("a renewal error after classification blocks the file write", async () => {
  await photos([1]);
  let classified = false;
  stubClassification(() => {
    classified = true;
    return "identity_document";
  });
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  onTestFinished(() => {
    vi.useRealTimers();
  });
  let fail!: () => void;
  const failed = new Promise<void>((resolve) => {
    fail = resolve;
  });
  const renew = async () => {
    if (classified) {
      fail();
      throw new Error("Renewal unavailable");
    }
    return true;
  };

  const read = jobClaim.run(renew, () => processReport("r", reportUsage()));
  const stopped = expect(read).rejects.toThrow();
  await failed;
  await vi.runAllTimersAsync();
  await stopped;
  expect(classified).toBe(true);
  expect(files.saved).toEqual([]);
  expect(files.queued.size).toBe(0);
  expect(files.remove).not.toHaveBeenCalled();
});

async function pdfWithIdentityPage() {
  const pdf = await readFile(new URL("../../../fixtures/two-pages.pdf", import.meta.url));
  files.rows.push({ id: "file-0", storagePath: "path-0", mime: "application/pdf" });
  files.raw.set("path-0", pdf);
  edge.create.mockResolvedValue({
    content: [
      {
        type: "tool_use",
        name: "classify_pages",
        input: { pages: ["lab_panel", "identity_document"] },
      },
    ],
    usage: { input_tokens: 10, output_tokens: 1 },
  });
  files.missing = true;
}

async function distinctPdfs(count: number) {
  const template = await readFile(new URL("../../../fixtures/two-pages.pdf", import.meta.url));
  const offset = template.indexOf("13.5");
  expect(offset).toBeGreaterThan(0);
  for (let index = 0; index < count; index++) {
    const storagePath = `path-${index}`;
    const pdf = Buffer.from(template);
    pdf.write(`13.${index}`, offset);
    files.rows.push({ id: `file-${index}`, storagePath, mime: "application/pdf" });
    files.raw.set(storagePath, pdf);
  }
}

function stubPdfClassification(second?: Error | "refusal") {
  let active = 0;
  let calls = 0;
  const timing = { peak: 0 };
  edge.create.mockImplementation(async ({ tools }: ToolRequest) => {
    const { name } = tools[0];
    if (name === "record_extraction") throw extractionError;
    expect(name).toBe("classify_pages");
    calls++;
    if (calls === 2 && second instanceof Error) throw second;
    if (calls === 2 && second === "refusal") {
      return {
        content: [],
        stop_reason: "refusal",
        usage: { input_tokens: 10, output_tokens: 1 },
      };
    }
    active++;
    timing.peak = Math.max(timing.peak, active);
    await delay(100);
    active--;
    const input = { pages: ["lab_panel", "identity_document"] };
    return {
      content: [{ type: "tool_use", name, input }],
      usage: { input_tokens: 10, output_tokens: 1 },
    };
  });
  return timing;
}

async function largePdfs(count: number) {
  await distinctPdfs(count);
  const dir = await mkdtemp(join(tmpdir(), "mediwise-trim-"));
  onTestFinished(() => rm(dir, { recursive: true, force: true }));
  const filler = join(dir, "filler.bin");
  const input = join(dir, "input.pdf");
  const retainedPages = new Map<string, string>();
  await writeFile(filler, randomBytes(11 * 1024 * 1024));
  for (const [path, pdf] of files.raw) {
    const pages = await pdfPageTexts(pdf);
    expect(pages).toEqual([expect.any(String), null]);
    retainedPages.set(path, pages![0]!);
    const output = join(dir, `${path}.pdf`);
    await writeFile(input, pdf);
    await runPdfTool("pdfattach", [input, filler, output]);
    const large = await readFile(output);
    expect(large.length).toBeGreaterThan(10 * 1024 * 1024);
    files.raw.set(path, large);
  }
  return retainedPages;
}

test("report processing disables the libvips operation cache", () => {
  expect(sharp.cache()).toMatchObject({ memory: { max: 0 }, files: { max: 0 }, items: { max: 0 } });
});

test.each(["photo", "single-page PDF"])(
  "a %s releases its downloaded bytes before classification",
  async (kind) => {
    if (kind === "photo") await photos([1]);
    else {
      await distinctPdfs(1);
      files.raw.set("path-0", await keepPdfPages(files.raw.get("path-0")!, [0]));
    }
    const raw = files.raw.get("path-0")!;
    const downloaded = Buffer.alloc(raw.length);
    raw.copy(downloaded);
    files.read.mockReturnValueOnce(downloaded);
    edge.create.mockImplementationOnce(({ tools }: ToolRequest) => {
      expect(tools[0].name).toBe("classify_pages");
      expect(downloaded.byteLength).toBe(0);
      throw extractionError;
    });

    await expect(processReport("r", reportUsage())).rejects.toBe(extractionError);
  },
);

test("each large PDF is trimmed and uploaded before the next download", async () => {
  const retainedPages = await largePdfs(4);
  stubPdfClassification();
  files.upload.mockImplementation(async (newPath: string) => {
    const path = `path-${files.downloads - 1}`;
    expect(files.reserved.has(newPath)).toBe(true);
    expect(files.downloaded.get(path)?.byteLength).toBe(0);
    expect(files.raw.get(path)!.byteLength).toBeGreaterThan(10 * 1024 * 1024);
    files.transfers.push(`upload ${newPath}`);
  });

  await expect(processReport("r", reportUsage())).rejects.toBe(extractionError);

  expect(files.transfers).toEqual(
    files.rows.flatMap(({ storagePath }, i) => [`download path-${i}`, `upload ${storagePath}`]),
  );
  for (const [index, { storagePath }] of files.rows.entries()) {
    const [path, data, mime] = files.upload.mock.calls[index]!;
    expect(path).toBe(storagePath);
    expect(path).not.toBe(`path-${index}`);
    expect(mime).toBe("application/pdf");
    expect(await pdfPageTexts(data)).toEqual([retainedPages.get(`path-${index}`)]);
  }
}, 30_000);

function trackTrimmedUploads(retainedPages: Map<string, string>, uploadError?: Error) {
  const uploaded: [string, Buffer][] = [];
  files.upload.mockImplementation(async (path: string, data: Buffer) => {
    if (files.upload.mock.calls.length === 2 && uploadError) throw uploadError;
    uploaded.push([path, data]);
  });
  return async (indexes: number[]) => {
    expect(uploaded.map(([path]) => path)).toEqual(indexes.map((i) => files.rows[i]!.storagePath));
    expect(files.saved).toEqual(indexes.map((index) => `file-${index}`));
    for (const [i, [, data]] of uploaded.entries()) {
      expect(await pdfPageTexts(data)).toEqual([retainedPages.get(`path-${indexes[i]}`)]);
    }
  };
}

test.each(["classification", "download", "upload"])(
  "a failed %s on the second large PDF still allows every other PDF to be trimmed",
  async (step) => {
    const retainedPages = await largePdfs(4);
    const failure = new Error(`${step} failed`);
    if (step === "download") {
      files.read.mockImplementation((path) => {
        if (path === "path-1") throw failure;
        return Buffer.from(files.raw.get(path)!);
      });
    }
    stubPdfClassification(step === "classification" ? failure : undefined);
    const uploadError = step === "upload" ? failure : undefined;
    const expectTrimmed = trackTrimmedUploads(retainedPages, uploadError);

    await expect(processReport("r", reportUsage())).rejects.toBe(failure);

    await expectTrimmed([0, 2, 3]);
  },
  30_000,
);

test("a refusal trims the other large PDFs in its four-file window only", async () => {
  const retainedPages = await largePdfs(6);
  stubPdfClassification("refusal");
  const expectTrimmed = trackTrimmedUploads(retainedPages);

  await expect(processReport("r", reportUsage(), false, "job")).rejects.toStrictEqual(
    new ReadStoppedError("refusal"),
  );

  await expectTrimmed([0, 2, 3, 4]);
  expect(files.read.mock.calls.map(([path]) => path)).toEqual([
    ...Array.from({ length: 6 }, (_, index) => `path-${index}`),
    "path-0",
    "path-1",
    "path-2",
    "path-3",
    "path-4",
  ]);
  expect(edge.create).toHaveBeenCalledTimes(5);
}, 30_000);

test("four small two-page PDFs classify in parallel after the first PDF", async () => {
  await distinctPdfs(5);
  const timing = stubPdfClassification();

  await expect(processReport("r", reportUsage())).rejects.toBe(extractionError);

  expect(timing.peak).toBe(4);
  expect(files.upload).toHaveBeenCalledTimes(5);
}, 30_000);

test("trimming a PDF view leaves its shared backing store intact", async () => {
  await distinctPdfs(1);
  const pdf = files.raw.get("path-0")!;
  const shared = Buffer.alloc(pdf.length + 1, 42);
  pdf.copy(shared, 1);
  files.read.mockReturnValueOnce(shared.subarray(1));
  stubPdfClassification();

  await expect(processReport("r", reportUsage())).rejects.toBe(extractionError);

  expect(files.upload).toHaveBeenCalledTimes(1);
  expect(shared[0]).toBe(42);
  expect(shared.subarray(1)).toEqual(pdf);
});

test("a trimmed PDF keeps the same film on cached and operator re-reads", async () => {
  const pdf = await readFile(new URL("../../../fixtures/two-pages.pdf", import.meta.url));
  expect(await pdfPageTexts(pdf)).toEqual([expect.any(String), null]);
  files.rows.push({ id: "file-0", storagePath: "path-0", mime: "application/pdf" });
  files.raw.set("path-0", pdf);
  files.upload.mockImplementationOnce(async (path: string, data: Buffer) => {
    files.raw.set(path, data);
  });
  const input = { pages: ["identity_document", "raw_image"] };
  edge.create.mockResolvedValueOnce({
    content: [{ type: "tool_use", name: "classify_pages", input }],
    usage: { input_tokens: 10, output_tokens: 1 },
  });

  await expect(processReport("r", reportUsage())).resolves.toBe(true);
  expect(files.saveResult).toHaveBeenCalledTimes(1);
  const first = files.saveResult.mock.calls[0]!.slice(0, 8);
  expect(first).toMatchObject(["r", { score: null }, [], [], [], [], [], []]);
  const { storagePath, pageClasses } = files.rows[0]!;
  expect(storagePath).not.toBe("path-0");
  expect(pageClasses).toEqual(["identity_document", "raw_image"]);
  expect(files.upload).toHaveBeenCalledExactlyOnceWith(
    storagePath,
    expect.any(Buffer),
    "application/pdf",
  );
  expect(await pdfPageTexts(files.raw.get(storagePath)!)).toEqual([null]);

  await expect(processReport("r", reportUsage())).resolves.toBe(true);
  expect(files.read).toHaveBeenLastCalledWith(storagePath);
  expect(files.saveResult).toHaveBeenCalledTimes(2);
  expect(files.saveResult.mock.calls[1]!.slice(0, 8)).toEqual(first);

  files.read.mockClear();
  files.upload.mockClear();
  files.remove.mockClear();
  edge.create.mockClear().mockResolvedValueOnce({
    content: [{ type: "tool_use", name: "classify_pages", input: { pages: ["raw_image"] } }],
    usage: { input_tokens: 10, output_tokens: 1 },
  });

  await expect(processReport("r", reportUsage(), true, "operator")).resolves.toBe(true);
  expect(files.read).toHaveBeenCalledExactlyOnceWith(storagePath);
  expect(edge.create).toHaveBeenCalledTimes(1);
  expect(files.rows[0]).toMatchObject({ storagePath, pageClasses: input.pages });
  expect(files.upload).not.toHaveBeenCalled();
  expect(files.originals.has(storagePath)).toBe(false);
  expect(files.queued.has(storagePath)).toBe(false);
  expect(files.remove).not.toHaveBeenCalled();
  expect(files.saveResult).toHaveBeenCalledTimes(3);
  expect(files.saveResult.mock.calls[2]!.slice(0, 8)).toEqual([
    ...first.slice(0, 7),
    [{ id: "file-0", sha256: expect.any(String), pageClasses: ["identity_document", "raw_image"] }],
  ]);
});

test.each(["swap", "classification", "identity", "duplicate"])(
  "a file dropped during %s prevents completion even with another readable file",
  async (step) => {
    if (step === "swap") await pdfWithIdentityPage();
    else {
      await photos([1]);
      files.missing = true;
      stubClassification(() => (step === "identity" ? "identity_document" : "raw_image"));
      if (step === "duplicate") {
        files.known = true;
        files.rows[0]!.sha256 = "hash";
      }
    }
    files.rows.push({
      id: "film",
      storagePath: "film.jpg",
      mime: "image/jpeg",
      pageClasses: ["raw_image"],
    });
    const film = await sharp({
      create: { width: 20, height: 20, channels: 3, background: "white" },
    })
      .jpeg()
      .toBuffer();
    files.raw.set("film.jpg", film);
    await expect(processReport("r", reportUsage())).rejects.toMatchObject({
      status: 422,
      message:
        "We could not remove the ID page, so we deleted every file of this report. Upload the report again.",
    });
    expect(files.saveResult).not.toHaveBeenCalled();
  },
);

test("a vanished claim takes priority over a failed file update", async () => {
  await photos([1]);
  files.missing = true;
  stubClassification(() => "raw_image");
  const read = jobClaim.run(
    async () => {
      if (files.saved.length) throw new ClaimLostError("missing");
      return true;
    },
    () => processReport("r", reportUsage()),
  );
  await expect(read).resolves.toBe(false);
  expect(files.saveResult).not.toHaveBeenCalled();
});

test("a failed queue insert cannot drop a file another worker already trimmed", async () => {
  await distinctPdfs(1);
  stubPdfClassification();
  const trimmed = {
    ...files.rows[0]!,
    storagePath: "trimmed.pdf",
    pageClasses: ["lab_panel", "identity_document"],
  };
  files.markOriginal.mockImplementationOnce(async () => {
    files.rows[0] = { ...trimmed };
    throw new Error("Queue unavailable");
  });

  await expect(processReport("r", reportUsage(), false, "job")).rejects.toMatchObject({
    status: 422,
    message: trimFailureMessage,
  });
  expect(files.rows[0]).toEqual(trimmed);
  expect(files.queued.has(trimmed.storagePath)).toBe(false);
  expect(files.remove).not.toHaveBeenCalled();
});

test("a reread retries a failed drop and rejects after removing the flagged file", async () => {
  await photos([1]);
  files.status = "done";
  files.rows[0]!.pageClasses = ["lab_panel"];
  files.originals.add("path-0");
  const errors = vi.spyOn(files.saveErrors, "get").mockReturnValueOnce(files.saveError);
  onTestFinished(() => errors.mockRestore());

  await expect(processReport("r", reportUsage())).rejects.toMatchObject({
    status: 422,
    message: readFailureMessage,
  });
  expect(files.saved).toEqual(["file-0", "file-0"]);
  expect(files.rows[0]).toMatchObject({ skipReason: "identity", pageClasses: null });
  expect(files.remove).toHaveBeenCalledExactlyOnceWith(["path-0"]);
  expect(edge.create).not.toHaveBeenCalled();
});

test("a failed drop surfaces its error and a retry drops the pending file", async () => {
  const storagePath = "failed-marker.pdf";
  const pdf = await readFile(new URL("../../../fixtures/two-pages.pdf", import.meta.url));
  const original = { id: "file-0", storagePath, mime: "application/pdf", pageClasses: null };
  files.rows.push(original);
  files.raw.set(storagePath, pdf);
  stubPdfClassification();
  const failure = new Error("Marker unavailable");
  files.markOriginal.mockRejectedValue(failure);
  files.saveErrors.set(original.id, files.saveError);
  const read = () => processReport("r", reportUsage(), false, "job");
  await expect(read()).rejects.toBe(files.saveError);
  expect(files.originals.has(storagePath)).toBe(false);
  expect(files.upload).not.toHaveBeenCalled();
  expect(files.remove).not.toHaveBeenCalled();

  files.saveErrors.clear();
  await expect(read()).rejects.toMatchObject({ status: 422, message: trimFailureMessage });
  expect(files.markOriginal).toHaveBeenNthCalledWith(2, storagePath);
  expect(original).toMatchObject({ skipReason: "identity", pageClasses: null });
  expect(edge.create).toHaveBeenCalledTimes(1);
  expect(files.saveResult).not.toHaveBeenCalled();
});

test("a deleted original stops the whole report before any download or Claude call", async () => {
  await photos([1, 2]);
  Object.assign(files.rows[1]!, { skipReason: "identity", pageClasses: null });
  await expect(processReport("r", reportUsage())).rejects.toMatchObject({
    status: 422,
    message:
      "We could not remove the ID page, so we deleted every file of this report. Upload the report again.",
  });
  expect(files.downloads).toBe(0);
  expect(edge.create).not.toHaveBeenCalled();
});

test("an untrimmable PDF takes priority over an earlier damaged photo", async () => {
  await distinctPdfs(1);
  files.rows.unshift({ id: "photo", storagePath: "photo.jpg", mime: "image/jpeg" });
  files.raw.set("photo.jpg", Buffer.from("damaged photo"));
  stubPdfClassification();
  const pdf = await import("../../lib/pdf-pages.js");
  const failure = new AppError(422, pdfTrimFailureMessage);
  const trim = vi.spyOn(pdf, "keepPdfPages").mockRejectedValueOnce(failure);
  onTestFinished(() => trim.mockRestore());

  await expect(processReport("r", reportUsage())).rejects.toBe(failure);
  expect(files.markOriginal).toHaveBeenCalledExactlyOnceWith("path-0");
});

test("a lost claim takes priority over an earlier untrimmable PDF", async () => {
  await distinctPdfs(2);
  const lost = new ClaimLostError();
  stubPdfClassification(lost);
  const pdf = await import("../../lib/pdf-pages.js");
  const trim = vi
    .spyOn(pdf, "keepPdfPages")
    .mockRejectedValueOnce(new AppError(422, pdfTrimFailureMessage));
  onTestFinished(() => trim.mockRestore());

  await expect(processReport("r", reportUsage())).rejects.toBe(lost);
  expect(files.markOriginal).toHaveBeenCalledExactlyOnceWith("path-0");
});

test.each([
  { step: "trim", expected: pdfTrimFailureMessage },
  { step: "upload", expected: trimFailureMessage },
])("a final $step failure deletes the PDF and gives upload advice", async ({ step, expected }) => {
  await distinctPdfs(1);
  stubPdfClassification();
  const original = files.rows[0]!;
  files.remove.mockImplementation(async (paths: string[]) => {
    for (const path of paths) files.raw.delete(path);
  });
  const failure = step === "trim" ? new AppError(422, pdfTrimFailureMessage) : new Error("Upload");
  if (step === "trim") {
    const pdf = await import("../../lib/pdf-pages.js");
    const trim = vi.spyOn(pdf, "keepPdfPages").mockRejectedValueOnce(failure);
    onTestFinished(() => trim.mockRestore());
  } else {
    files.upload.mockRejectedValueOnce(failure);
  }
  const error = await processReport("r", reportUsage()).catch((caught: unknown) => caught);
  expect(error).toBe(failure);
  expect(files.originals.has(original.storagePath)).toBe(true);
  const stored = { status: "processing", error: "" };
  files.updateStatus.mockImplementationOnce(async (...args) => {
    const trimFailure = args[8];
    if (!trimFailure || !files.originals.has(original.storagePath)) return "updated" as const;
    files.status = args[1];
    stored.status = args[1];
    stored.error = trimFailure.message;
    Object.assign(original, { skipReason: "identity", pageClasses: null });
    files.queued.add(original.storagePath);
    return "dropped" as const;
  });
  await failReport("r", error);
  expect(stored).toEqual({ status: "failed", error: expected });
  expect(files.raw.has(original.storagePath)).toBe(false);
  await expect(retryReport("owner", "r")).rejects.toMatchObject({ status: 409 });
});

test("a failed identity-only skip protects the original when a retry misses the ID", async () => {
  await photos([1]);
  const original = files.rows[0]!;
  original.pageClasses = null;
  stubClassification(() => "identity_document");
  files.saveErrors.set(original.id, files.saveError);
  await expect(processReport("r", reportUsage())).rejects.toBe(files.saveError);

  files.saveErrors.clear();
  files.status = "queued";
  stubClassification(() => "lab_panel");
  await expect(processReport("r", reportUsage())).rejects.toMatchObject({
    status: 422,
    message: trimFailureMessage,
  });
  expect(original.pageClasses).toBeNull();
});

test.each(["classification", "file write"])(
  "an ID flag survives claim loss during a sibling's %s",
  async (step) => {
    await photos([1, 2, 3]);
    const flagged = files.rows[2]!;
    flagged.pageClasses = null;
    const lost = new ClaimLostError();
    if (step === "file write") files.saveErrors.set("file-1", lost);
    stubClassification((photo) => {
      if (photo === 2 && step === "classification") throw lost;
      return photo === 3 ? "identity_document" : "lab_panel";
    });

    await expect(processReport("r", reportUsage())).rejects.toBe(lost);
    expect(files.originals.has(flagged.storagePath)).toBe(true);
    expect(flagged.pageClasses).toBeNull();
    expect(files.remove).not.toHaveBeenCalled();

    files.saveErrors.clear();
    files.status = "queued";
    const { extracted } = stubClassification();
    await expect(processReport("r", reportUsage())).rejects.toMatchObject({
      status: 422,
      message: trimFailureMessage,
    });
    expect(extracted).toEqual([]);
    expect(flagged.pageClasses).toBeNull();
  },
);

test.each([
  { step: "upload", reclassify: true },
  { step: "swap", reclassify: false },
])(
  "a finished report blocks a re-read after a failed $step with reclassify=$reclassify",
  async ({ step, reclassify }) => {
    await distinctPdfs(1);
    const original = files.rows[0]!;
    original.pageClasses = ["lab_panel", "lab_panel"];
    stubPdfClassification();
    const failure = new Error("Interrupted trim");
    if (step === "upload") files.upload.mockRejectedValueOnce(failure);
    else files.saveErrors.set(original.id, failure);

    await expect(processReport("r", reportUsage(), true)).rejects.toBe(failure);
    expect(files.originals.has(original.storagePath)).toBe(true);

    files.saveErrors.clear();
    files.status = "done";
    edge.create.mockReset().mockResolvedValueOnce({
      content: [
        { type: "tool_use", name: "classify_pages", input: { pages: ["lab_panel", "lab_panel"] } },
      ],
      usage: { input_tokens: 10, output_tokens: 1 },
    });
    await expect(processReport("r", reportUsage(), reclassify)).rejects.toMatchObject({
      status: 422,
      message: readFailureMessage,
    });
    expect(edge.create).not.toHaveBeenCalled();
    expect(files.upload).toHaveBeenCalledTimes(1);
    expect(files.saveResult).not.toHaveBeenCalled();
    expect(original).toMatchObject({
      storagePath: "path-0",
      skipReason: "identity",
      pageClasses: null,
    });
    expect(files.remove).toHaveBeenCalledWith(["path-0"]);
  },
);

test.each([
  { inputTokens: 1 },
  { outputTokens: 1 },
  { cachedInputTokens: 1 },
  { cacheWriteTokens: 1 },
  { unrecordedCalls: 1 },
])("a partly paid read resumes without another page count for %j", async (paid) => {
  await distinctPdfs(1);
  files.rows[0]!.pageClasses = ["raw_image", "raw_image"];
  const usage = reportUsage();
  Object.assign(usage.classify, paid);
  await expect(processReport("r", usage, false, "job")).resolves.toBe(true);
  expect(files.downloads).toBe(1);
  expect(edge.create).not.toHaveBeenCalled();
});

test("an operator retry reads the stored PDF once", async () => {
  await distinctPdfs(1);
  files.rows[0]!.pageClasses = ["raw_image", "raw_image"];
  await expect(processReport("r", reportUsage(), false, "job", true)).resolves.toBe(true);
  expect(files.downloads).toBe(1);
  expect(edge.create).not.toHaveBeenCalled();
});

test("a job can read a queued live PDF after a lost swap response", async () => {
  await distinctPdfs(1);
  const file = files.rows[0]!;
  const trimmed = await keepPdfPages(files.raw.get(file.storagePath)!, [1]);
  files.raw.set(file.storagePath, trimmed);
  file.pageClasses = ["identity_document", "raw_image"];
  files.originals.add(file.storagePath);

  await expect(processReport("r", reportUsage(), false, "job")).resolves.toBe(true);
  expect(files.read.mock.calls).toEqual([[file.storagePath], [file.storagePath]]);
  expect(files.saveResult).toHaveBeenCalledTimes(1);
  expect(edge.create).not.toHaveBeenCalled();
  expect(files.remove).not.toHaveBeenCalled();
});

test("a read stops when another worker flags the original during classification", async () => {
  await photos([1]);
  const original = files.rows[0]!;
  original.pageClasses = null;
  const { extracted } = stubClassification(() => {
    files.originals.add(original.storagePath);
    return "lab_panel";
  });

  await expect(processReport("r", reportUsage())).rejects.toMatchObject({
    status: 422,
    message: trimFailureMessage,
  });
  expect(original.pageClasses).toBeNull();
  expect(extracted).toEqual([]);
  expect(files.saveResult).not.toHaveBeenCalled();
});

test("a reread stops when another worker queues the original during classification", async () => {
  await photos([1]);
  files.status = "done";
  const original = files.rows[0]!;
  original.pageClasses = null;
  const { extracted } = stubClassification(() => {
    files.originals.add(original.storagePath);
    return "lab_panel";
  });

  await expect(processReport("r", reportUsage())).rejects.toMatchObject({
    status: 422,
    message: readFailureMessage,
  });
  expect(extracted).toEqual([]);
  expect(files.remove).not.toHaveBeenCalled();
  expect(files.saveResult).not.toHaveBeenCalled();
});

test("a retry that misses an ID page cannot save classes on the queued original", async () => {
  await distinctPdfs(1);
  const original = files.rows[0]!;
  original.pageClasses = null;
  stubPdfClassification();
  const failure = new Error("Upload interrupted");
  files.upload.mockRejectedValueOnce(failure);
  await expect(processReport("r", reportUsage())).rejects.toBe(failure);

  files.status = "queued";
  edge.create.mockResolvedValueOnce({
    content: [
      {
        type: "tool_use",
        name: "classify_pages",
        input: { pages: ["lab_panel", "raw_image"] },
      },
    ],
    usage: { input_tokens: 10, output_tokens: 1 },
  });
  await expect(processReport("r", reportUsage())).rejects.toMatchObject({
    status: 422,
    message: trimFailureMessage,
  });
  expect(original).toMatchObject({ storagePath: "path-0", pageClasses: null });
});

test("a retry that flags a different ID page removes both pages without extraction", async () => {
  await distinctPdfs(1);
  const original = files.rows[0]!;
  original.pageClasses = null;
  stubPdfClassification();
  const failure = new Error("Upload interrupted");
  files.upload.mockRejectedValueOnce(failure);
  await expect(processReport("r", reportUsage())).rejects.toBe(failure);
  expect(files.originals.has("path-0")).toBe(true);

  files.status = "queued";
  edge.create.mockResolvedValueOnce({
    content: [
      {
        type: "tool_use",
        name: "classify_pages",
        input: { pages: ["identity_document", "lab_panel"] },
      },
    ],
    usage: { input_tokens: 10, output_tokens: 1 },
  });
  await expect(processReport("r", reportUsage())).rejects.toMatchObject({
    status: 422,
    message: "We found no lab values in this report. Upload a lab report.",
  });
  expect(files.upload).toHaveBeenCalledTimes(1);
  expect(files.skipped.get(original.id)).toBe("identity");
  expect(files.remove).toHaveBeenLastCalledWith([files.upload.mock.calls[0]![0], "path-0"]);
  expect(files.saveResult).not.toHaveBeenCalled();
  const requests: ToolRequest[] = edge.create.mock.calls.map(([request]) => request);
  expect(requests.map(({ tools }) => tools[0].name)).toEqual(["classify_pages", "classify_pages"]);
});

test.each(["upload", "swap"])("a failed %s leaves the original PDF for retry", async (step) => {
  await distinctPdfs(1);
  files.rows[0]!.pageClasses = null;
  stubPdfClassification();
  const failure = new Error("Interrupted trim");
  if (step === "upload") files.upload.mockRejectedValueOnce(failure);
  else files.saveErrors.set("file-0", failure);

  await expect(processReport("r", reportUsage())).rejects.toBe(failure);

  expect(files.rows[0]!.storagePath).toBe("path-0");
  const [abandoned] = files.upload.mock.calls[0]!;
  expect(files.reserved.size).toBe(0);
  expect(files.remove).toHaveBeenCalledWith([abandoned]);

  files.saveErrors.clear();
  files.status = "queued";
  await expect(processReport("r", reportUsage())).rejects.toBe(extractionError);
  expect(files.read).toHaveBeenLastCalledWith("path-0");
  expect(files.upload).toHaveBeenCalledTimes(2);
  expect(files.rows[0]!.storagePath).not.toBe(abandoned);
  expect(files.remove).toHaveBeenLastCalledWith([abandoned, "path-0"]);
});

test.each([
  { earlier: [0], later: [0], sameProcess: true, removed: [0] },
  { earlier: [0], later: [2], sameProcess: true, removed: [0, 2] },
  { earlier: [0, 2], later: [2], sameProcess: true, removed: [0, 2] },
  { earlier: [0], later: [], sameProcess: true, removed: null },
  { earlier: [0], later: [2], sameProcess: false, removed: null },
  { earlier: [0], later: [0, 1, 2], sameProcess: false, removed: [0, 1, 2] },
  { earlier: [0], later: [], sameProcess: false, removed: null },
])(
  "a job retry checks flags $earlier then $later with sameProcess=$sameProcess",
  async ({ earlier, later, sameProcess, removed }) => {
    const storagePath = `retry-${randomBytes(8).toString("hex")}.pdf`;
    const url = new URL("../../../fixtures/golden/sample-2024.pdf", import.meta.url);
    const indexes = [0, 1, 2];
    files.raw.set(storagePath, await keepPdfPages(await readFile(url), indexes));
    files.rows.push({ id: "file-0", storagePath, mime: "application/pdf", pageClasses: null });
    const classes = (flags: number[]) =>
      indexes.map((i) => (flags.includes(i) ? "identity_document" : "raw_image"));
    const read = (flags: number[]) => {
      const input = { pages: classes(flags) };
      edge.create.mockResolvedValueOnce({
        content: [{ type: "tool_use", name: "classify_pages", input }],
        usage: { input_tokens: 10, output_tokens: 1 },
      });
      return processReport("r", reportUsage(), false, "job");
    };
    const pdf = await import("../../lib/pdf-pages.js");
    const trim = vi.spyOn(pdf, "keepPdfPages");
    onTestFinished(() => trim.mockRestore());
    if (sameProcess) {
      const failure = new Error("Trim interrupted");
      trim.mockRejectedValueOnce(failure);
      await expect(read(earlier)).rejects.toBe(failure);
      expect(files.originals.has(storagePath)).toBe(true);
      expect(files.remove).not.toHaveBeenCalled();
      trim.mockClear();
    } else {
      files.originals.add(storagePath);
    }

    if (!removed) {
      const error = { status: 422, message: trimFailureMessage };
      await expect(read(later)).rejects.toMatchObject(error);
      if (!sameProcess) await expect(read(earlier)).rejects.toMatchObject(error);
      expect(trim).not.toHaveBeenCalled();
      expect(files.upload).not.toHaveBeenCalled();
      expect(files.remove).not.toHaveBeenCalled();
      expect(files.rows[0]).toMatchObject({ storagePath, pageClasses: null });
      expect(files.saveResult).not.toHaveBeenCalled();
      return;
    }

    const kept = indexes.filter((i) => !removed.includes(i));
    if (kept.length === 0) {
      await expect(read(later)).rejects.toMatchObject({ status: 422 });
      expect(files.skipped.get("file-0")).toBe("identity");
      expect(files.remove).toHaveBeenCalledExactlyOnceWith([storagePath]);
      return;
    }
    await expect(read(later)).resolves.toBe(true);
    expect(trim).toHaveBeenCalledExactlyOnceWith(expect.any(Buffer), kept);
    const [path, stored] = files.upload.mock.calls[0]!;
    expect(path).not.toBe(storagePath);
    expect(files.rows[0]).toMatchObject({ storagePath: path, pageClasses: classes(removed) });
    expect(await pdfPageTexts(stored)).toHaveLength(kept.length);
    expect(files.remove).toHaveBeenCalledExactlyOnceWith([storagePath]);
    expect(files.saveResult).toHaveBeenCalledTimes(1);
  },
);

test("account deletion during upload removes the trimmed PDF when the job disappears", async () => {
  await distinctPdfs(1);
  stubPdfClassification();
  files.upload.mockImplementationOnce(async (path: string, data: Buffer) => {
    files.raw.set(path, data);
    files.deleted.mockResolvedValue(true);
    files.rows.length = 0;
    files.raw.delete("path-0");
  });
  files.remove.mockImplementationOnce(async (paths: string[]) => {
    for (const path of paths) files.raw.delete(path);
  });
  const renew = async () => {
    if (await files.deleted()) throw new ClaimLostError("missing");
    return true;
  };

  await expect(jobClaim.run(renew, () => processReport("r", reportUsage()))).resolves.toBe(false);
  expect(files.raw.size).toBe(0);
  expect(files.reserved.size).toBe(0);
  expect(files.saved).toEqual([]);
});

test("a lost swap response leaves only the original PDF queued for deletion", async () => {
  await distinctPdfs(1);
  stubPdfClassification();
  const failure = new Error("Swap response lost");
  files.swapResponse.mockRejectedValueOnce(failure);

  await expect(processReport("r", reportUsage())).rejects.toBe(failure);
  const [path] = files.upload.mock.calls[0]!;
  expect(files.rows[0]!.storagePath).toBe(path);
  expect(files.reserved.size).toBe(0);
  expect([...files.queued]).toEqual(["path-0"]);
  expect(files.remove).toHaveBeenCalledExactlyOnceWith(["path-0"]);
});

test("a stale reservation check cannot queue the live PDF after a committed swap", async () => {
  await distinctPdfs(1);
  stubPdfClassification();
  const failure = new Error("Swap response lost");
  files.swapResponse.mockImplementationOnce(async () => {
    files.staleReservation = files.rows[0]!.storagePath;
    throw failure;
  });

  await expect(processReport("r", reportUsage())).rejects.toBe(failure);
  const [path] = files.upload.mock.calls[0]!;
  expect(files.rows[0]!.storagePath).toBe(path);
  expect([...files.queued]).toEqual(["path-0"]);
  expect(files.remove).toHaveBeenCalledExactlyOnceWith(["path-0"]);
});

test("an upload that stores the PDF but loses the response removes only the new object", async () => {
  await distinctPdfs(1);
  stubPdfClassification();
  const failure = new Error("Response lost");
  files.upload.mockImplementationOnce(async (path: string, data: Buffer) => {
    files.raw.set(path, data);
    throw failure;
  });
  files.remove.mockImplementationOnce(async (paths: string[]) => {
    for (const path of paths) files.raw.delete(path);
  });

  await expect(processReport("r", reportUsage())).rejects.toBe(failure);
  expect([...files.raw.keys()]).toEqual(["path-0"]);
  expect(files.reserved.size).toBe(0);
  expect(files.saved).toEqual([]);
});

test.each([
  { before: "an identity page", indexes: [0, 1], separate: false },
  { before: "a cover page", indexes: [2, 1], separate: false },
  { before: "an identity page and a cover page", indexes: [0, 2, 1], separate: false },
  { before: "a separate file and a cover page", indexes: [2, 1], separate: true },
])("both reads send only the lab letterhead after $before", async ({ indexes, separate }) => {
  const url = new URL("../../../fixtures/golden/sample-2024.pdf", import.meta.url);
  const sample = await readFile(url);
  const raw = await keepPdfPages(sample, indexes);
  const pages = indexes.map((index) => ["identity_document", "lab_panel", "other"][index]!);
  if (separate) {
    files.rows.push({ id: "cover", storagePath: "cover", mime: "application/pdf" });
    files.raw.set("cover", await keepPdfPages(sample, [0]));
  }
  files.rows.push({ id: "file-0", storagePath: "path-0", mime: "application/pdf" });
  files.raw.set("path-0", raw);
  files.upload.mockImplementation(async (path: string, data: Buffer) => {
    files.raw.set(path, data);
  });
  const reads: ToolBlock[][] = [];
  const classifications = separate ? [["other"], pages] : [pages];
  edge.create.mockImplementation(async ({ tools, messages }: ToolRequest) => {
    const { name } = tools[0];
    if (name === "record_extraction") {
      reads.push(messages[0].content);
      throw extractionError;
    }
    expect(name).toBe("classify_pages");
    return {
      content: [{ type: "tool_use", name, input: { pages: classifications.shift() } }],
      usage: { input_tokens: 10, output_tokens: 1 },
    };
  });

  await expect(processReport("r", reportUsage())).rejects.toBe(extractionError);
  if (!separate && !pages.includes("identity_document")) expect(files.downloads).toBe(1);
  const { storagePath, pageClasses } = files.rows.at(-1)!;
  if (pages.includes("identity_document")) expect(storagePath).not.toBe("path-0");
  expect(pageClasses).toEqual(pages);
  const stored = files.raw.get(storagePath)!;
  const labIndex = pages.includes("other") ? 1 : 0;
  const header = (await renderPdfHeader(stored, labIndex)).toString("base64");
  if (pages.includes("identity_document")) {
    expect(header).not.toBe((await renderPdfHeader(raw)).toString("base64"));
  }
  if (labIndex) expect(header).not.toBe((await renderPdfHeader(stored)).toString("base64"));
  if (separate) {
    expect(header).not.toBe((await renderPdfHeader(files.raw.get("cover")!)).toString("base64"));
  }
  files.read.mockClear();
  await expect(processReport("r", reportUsage())).rejects.toBe(extractionError);

  expect(files.read).toHaveBeenCalledWith(storagePath);
  expect(reads).toHaveLength(2);
  for (const content of reads) {
    const images = content.flatMap((block) => (block.type === "image" ? [block.source.data] : []));
    const text = content.flatMap((block) => (block.type === "text" ? [block.text] : [])).join("\n");
    expect(images).toEqual([header]);
    expect(text).toContain("Kidney");
    expect(text).not.toMatch(/Arjun Mehta|SD24030917/);
  }
});

test("a failed letterhead render leaves the trimmed PDF and page classes saved", async () => {
  const url = new URL("../../../fixtures/golden/sample-2024.pdf", import.meta.url);
  const raw = await keepPdfPages(await readFile(url), [0, 1]);
  const pages = ["identity_document", "lab_panel"];
  files.rows.push({ id: "file-0", storagePath: "path-0", mime: "application/pdf" });
  files.raw.set("path-0", raw);
  files.upload.mockImplementation(async (path: string, data: Buffer) => {
    files.raw.set(path, data);
  });
  edge.create.mockResolvedValueOnce({
    content: [{ type: "tool_use", name: "classify_pages", input: { pages } }],
    usage: { input_tokens: 10, output_tokens: 1 },
  });
  const poppler = await import("../../lib/poppler.js");
  const error = new Error("Letterhead render failed");
  const render = renderPdfHeader;
  const header = vi.spyOn(poppler, "renderPdfHeader");
  onTestFinished(() => header.mockRestore());
  header.mockImplementationOnce(render).mockRejectedValueOnce(error);

  await expect(processReport("r", reportUsage())).rejects.toBe(error);

  const { storagePath, pageClasses } = files.rows[0]!;
  expect(storagePath).not.toBe("path-0");
  expect(pageClasses).toEqual(pages);
  const stored = await pdfPageTexts(files.raw.get(storagePath)!);
  expect(stored).toEqual([expect.stringContaining("Kidney")]);
  expect(stored![0]).not.toMatch(/Arjun Mehta|SD24030917/);
});

test("removing a page downloads the PDF only once", async () => {
  await pdfWithIdentityPage();
  const renew = async () => files.upload.mock.calls.length === 0;

  const read = jobClaim.run(renew, () => processReport("r", reportUsage()));

  await expect(read).rejects.toBeInstanceOf(ClaimLostError);
  expect(files.upload).toHaveBeenCalledTimes(1);
  expect(files.downloads).toBe(1);
});

test.each(["reservation", "upload", "page classes", "deletion"])(
  "a claim lost before %s stops changes to a trimmed PDF",
  async (step) => {
    await pdfWithIdentityPage();
    const renew = async (purpose: "paid" | "write") => {
      if (step === "reservation") return purpose !== "write";
      if (step === "upload") return files.reserved.size === 0;
      if (step === "page classes") return files.upload.mock.calls.length === 0;
      return files.saved.length === 0;
    };

    const read = jobClaim.run(renew, () => processReport("r", reportUsage()));

    await expect(read).rejects.toBeInstanceOf(ClaimLostError);
    const uploaded = step === "page classes" || step === "deletion";
    expect(files.reserved.size).toBe(step === "upload" ? 1 : 0);
    expect(files.upload).toHaveBeenCalledTimes(uploaded ? 1 : 0);
    expect(files.saved).toEqual(step === "deletion" ? ["file-0"] : []);
    expect(files.queued.size).toBe(uploaded ? 1 : 0);
    if (uploaded) expect(files.remove).toHaveBeenCalledWith([files.upload.mock.calls[0]![0]]);
    else expect(files.remove).not.toHaveBeenCalled();
    expect(files.drains).toBe(uploaded ? 1 : 0);
  },
);

test.each([
  { step: "classification", sibling: "read stop" },
  { step: "file write", sibling: "read stop" },
  { step: "file write", sibling: "network error" },
])(
  "claim loss during $step takes precedence over a sibling $sibling",
  async ({ step, sibling }) => {
    await photos([1, 2, 3]);
    let live = true;
    stubClassification((photo) => {
      if (photo === 2) {
        if (sibling === "network error") throw new Error("Connection lost");
        throw new ReadStoppedError("refusal");
      }
      if (photo === 3) {
        if (step === "classification") throw new ClaimLostError();
        live = false;
      }
      return "lab_panel";
    });

    const read = jobClaim.run(
      async () => live,
      () => processReport("r", reportUsage()),
    );

    await expect(read).rejects.toBeInstanceOf(ClaimLostError);
    expect(files.saved).toEqual(["file-0"]);
  },
);

test("the first classification ends before the second one starts", async () => {
  await photos([1, 2, 3]);
  files.known = true;
  files.rows[0]!.sha256 = "hash";
  const { calls, timing } = stubClassification(async () => {
    await delay(30);
    return "lab_panel";
  });
  await expect(processReport("r", reportUsage())).rejects.toBe(extractionError);
  expect(calls).toEqual([2, 3]);
  expect(timing.peak).toBe(1);
});

test("extraction keeps upload order when later photos finish classification first", async () => {
  await photos([1, 2, 3]);
  const finished: number[] = [];
  let release!: () => void;
  const photo3Finished = new Promise<void>((resolve) => {
    release = resolve;
  });
  const { extracted } = stubClassification(async (photo) => {
    if (photo === 2) {
      await photo3Finished;
      await setImmediate();
    }
    finished.push(photo);
    if (photo === 3) release();
    return "lab_panel";
  });
  const usage = reportUsage();
  await expect(processReport("r", usage)).rejects.toBe(extractionError);
  expect(finished).toEqual([1, 3, 2]);
  expect(extracted).toEqual([1, 2, 3]);
  expect(usage.classify).toMatchObject({ inputTokens: 600, outputTokens: 60 });
});

test("photos with stored classes are reclassified in parallel and keep their order", async () => {
  await photos([1, 2, 3, 4]);
  for (const file of files.rows) {
    file.pageClasses = ["other"];
    file.sha256 = `hash-${file.id}`;
  }
  let started = 0;
  let release!: () => void;
  const allStarted = new Promise<void>((resolve) => {
    release = resolve;
  });
  const { extracted, timing } = stubClassification(async (photo) => {
    if (photo === 1) return "lab_panel";
    started++;
    if (started === 3) release();
    await allStarted;
    if (photo === 2) await setImmediate();
    return "lab_panel";
  });
  await expect(processReport("r", reportUsage(), true)).rejects.toBe(extractionError);
  expect(timing.peak).toBe(3);
  expect(extracted).toEqual([1, 2, 3, 4]);
});

const rereadFailure = { status: 422, message: readFailureMessage };
const droppedFile = { skipReason: "identity", pageClasses: null };

test("a new ID flag on a reread removes the file and leaves the saved results intact", async () => {
  await photos([1, 2]);
  files.status = "done";
  for (const file of files.rows) file.pageClasses = ["lab_panel"];
  const warn = vi.spyOn(log, "warn");
  onTestFinished(() => warn.mockRestore());
  const { extracted } = stubClassification((photo) =>
    photo === 2 ? "identity_document" : "lab_panel",
  );

  await expect(processReport("r", reportUsage(), true)).rejects.toMatchObject(rereadFailure);
  expect(warn).toHaveBeenCalledWith("reread report=r file=file-1 pages=1 step=identity_check");
  expect(files.rows[0]!.pageClasses).toEqual(["lab_panel"]);
  expect(files.rows[1]).toMatchObject(droppedFile);
  expect(files.saved).toEqual(["file-1"]);
  expect(files.remove).toHaveBeenCalledExactlyOnceWith(["path-1"]);
  expect(extracted).toEqual([]);
  expect(files.saveResult).not.toHaveBeenCalled();

  edge.create.mockClear();
  await expect(processReport("r", reportUsage(), true)).rejects.toMatchObject(rereadFailure);
  expect(edge.create).not.toHaveBeenCalled();
  expect(files.saveResult).not.toHaveBeenCalled();
});

test.each([
  { classes: "with", pageClasses: ["lab_panel"] },
  { classes: "without", pageClasses: null },
])(
  "a reread removes all queued originals $classes page classes before download",
  async ({ pageClasses }) => {
    await photos([1, 2, 3, 4]);
    files.status = "processing";
    if (pageClasses) Object.assign(files.rows[1]!, droppedFile);
    for (const file of files.rows.slice(2)) {
      file.pageClasses = pageClasses;
      files.originals.add(file.storagePath);
    }
    const warn = vi.spyOn(log, "warn");
    onTestFinished(() => warn.mockRestore());
    stubClassification();

    await expect(processReport("r", reportUsage())).rejects.toMatchObject(rereadFailure);
    expect(files.downloads).toBe(0);
    expect(edge.create).not.toHaveBeenCalled();
    expect(files.rows.slice(2)).toMatchObject([droppedFile, droppedFile]);
    expect(files.saved.toSorted()).toEqual(["file-2", "file-3"]);
    const removed = new Set(files.remove.mock.calls.flatMap(([paths]) => paths));
    expect(removed).toEqual(new Set(["path-2", "path-3"]));
    for (const id of ["file-2", "file-3"]) {
      expect(warn).toHaveBeenCalledWith(`reread report=r file=${id} step=identity_check`);
    }
    expect(files.saveResult).not.toHaveBeenCalled();
  },
);

test("a blocked reread logs the dropped file without claiming a new deletion", async () => {
  await photos([1, 2]);
  files.status = "done";
  Object.assign(files.rows[1]!, droppedFile);
  const warn = vi.spyOn(log, "warn");
  onTestFinished(() => warn.mockRestore());

  await expect(processReport("r", reportUsage())).rejects.toMatchObject(rereadFailure);
  expect(warn).toHaveBeenCalledExactlyOnceWith("reread report=r file=file-1 step=identity_check");
  expect(files.downloads).toBe(0);
  expect(edge.create).not.toHaveBeenCalled();
  expect(files.saved).toEqual([]);
  expect(files.remove).not.toHaveBeenCalled();
  expect(files.saveResult).not.toHaveBeenCalled();
});

test("a reread removes only the photo flagged during reclassification", async () => {
  await photos([1, 2]);
  files.status = "done";
  for (const file of files.rows) file.pageClasses = ["lab_panel"];
  const original = [...files.raw.keys()];
  files.remove.mockImplementation(async (paths: string[]) => {
    for (const path of paths) files.raw.delete(path);
  });
  const { extracted } = stubClassification((photo) =>
    photo === 1 ? "identity_document" : "lab_panel",
  );

  await expect(processReport("r", reportUsage(), true)).rejects.toMatchObject({ status: 422 });
  expect(files.read.mock.calls.map(([path]) => path)).toEqual(original);
  expect(edge.create.mock.calls.map(([request]) => request.tools[0].name)).toEqual([
    "classify_pages",
    "classify_pages",
  ]);
  expect([...files.raw.keys()]).toEqual(["path-1"]);
  expect(files.rows[0]).toMatchObject(droppedFile);
  expect(extracted).toEqual([]);
  expect(files.saved).toEqual(["file-0"]);
});

test("the owner can delete a report after an interrupted reread with no unfinished job", async () => {
  await photos([1]);
  files.rows[0]!.pageClasses = ["lab_panel"];
  files.status = "done";
  files.interrupt = new Error("Operator stopped after the status write");
  await expect(processReport("r", reportUsage(), true)).rejects.toBe(files.interrupt);
  expect(files.jobs).toEqual({ latest: "done", hasUnfinished: false });
  expect((await getReport("owner", "r")).status).toBe("processing");
  await expect(deleteReport("owner", "r")).resolves.toBeUndefined();
  await expect(getReport("owner", "r")).rejects.toMatchObject({ status: 404 });
});

test("an unfinished job prevents deletion of a processing report", async () => {
  files.status = "processing";
  files.jobs = { latest: "running", hasUnfinished: true };
  await expect(deleteReport("owner", "r")).rejects.toMatchObject({ status: 409 });
  expect((await getReport("owner", "r")).status).toBe("processing");
});

test("a reread removes both flagged photos and leaves the other unclassified", async () => {
  await photos([1, 2, 3]);
  files.status = "done";
  for (const file of files.rows) file.pageClasses = null;
  const warn = vi.spyOn(log, "warn");
  onTestFinished(() => warn.mockRestore());
  const { extracted } = stubClassification((photo) =>
    photo !== 2 ? "identity_document" : "lab_panel",
  );

  await expect(processReport("r", reportUsage())).rejects.toMatchObject({
    status: 422,
    message: readFailureMessage,
  });
  expect(files.rows.map((file) => file.pageClasses)).toEqual([null, null, null]);
  expect([...files.queued].sort()).toEqual(["path-0", "path-2"]);
  expect(extracted).toEqual([]);
  expect(files.saved.toSorted()).toEqual(["file-0", "file-2"]);
  expect(warn).toHaveBeenCalledWith("reread report=r file=file-0 pages=1 step=identity_check");
  expect(warn).toHaveBeenCalledWith("reread report=r file=file-2 pages=1 step=identity_check");
});

test("a reread keeps both identical photos without stored classes", async () => {
  await photos([1, 1]);
  files.status = "done";
  const { extracted } = stubClassification();
  await expect(processReport("r", reportUsage())).rejects.toBe(extractionError);
  expect(extracted).toEqual([1, 1]);
  expect(files.skipped.size).toBe(0);
  expect(files.queued.size).toBe(0);
});

test("a reread keeps a photo even when another report has the same hash", async () => {
  await photos([1]);
  files.status = "done";
  files.known = true;
  files.rows[0]!.sha256 = "hash";
  stubClassification(() => "raw_image");

  await expect(processReport("r", reportUsage())).resolves.toBe(true);
  expect(files.skipped.size).toBe(0);
  expect(files.queued.size).toBe(0);
  expect(files.saveResult.mock.calls[0]![9]).toBeUndefined();
});

test("a reread logs the stored page number and removes the flagged PDF", async () => {
  await distinctPdfs(1);
  files.status = "processing";
  const classes = ["identity_document", "lab_panel", "raw_image"];
  files.rows[0]!.pageClasses = [...classes];
  const warn = vi.spyOn(log, "warn");
  onTestFinished(() => warn.mockRestore());
  stubPdfClassification();

  await expect(processReport("r", reportUsage(), true)).rejects.toMatchObject({ status: 422 });
  expect(edge.create).toHaveBeenCalledTimes(1);
  expect(files.saved).toEqual(["file-0"]);
  expect(warn).toHaveBeenCalledExactlyOnceWith(
    "reread report=r file=file-0 pages=2 step=identity_check",
  );
  expect(files.rows[0]).toMatchObject(droppedFile);
  expect(files.markOriginal).toHaveBeenCalledExactlyOnceWith("path-0");
  expect(files.upload).not.toHaveBeenCalled();
  expect(files.remove).toHaveBeenCalledExactlyOnceWith(["path-0"]);
  expect(files.reserved.size).toBe(0);
});

test("a later reread stops before classification after a flagged photo was removed", async () => {
  await photos([1]);
  files.status = "processing";
  const original = files.rows[0]!;
  original.pageClasses = ["lab_panel"];
  stubClassification(() => "identity_document");

  await expect(processReport("r", reportUsage(), true, "operator")).rejects.toMatchObject({
    status: 422,
  });
  expect(files.remove).toHaveBeenCalledExactlyOnceWith([original.storagePath]);
  expect(files.status).toBe("processing");
  files.remove.mockClear();

  const warn = vi.spyOn(log, "warn");
  onTestFinished(() => warn.mockRestore());
  const { calls, extracted } = stubClassification(() => "lab_panel");
  await expect(processReport("r", reportUsage(), true, "operator")).rejects.toMatchObject({
    status: 422,
    message: readFailureMessage,
  });
  expect(warn).toHaveBeenCalledExactlyOnceWith("reread report=r file=file-0 step=identity_check");
  expect(calls).toEqual([]);
  expect(extracted).toEqual([]);
  expect(original).toMatchObject({ skipReason: "identity", pageClasses: null });
  expect(files.saveResult).not.toHaveBeenCalled();
  expect(files.remove).not.toHaveBeenCalled();
});

test("deletion during a reread stops further Claude calls", async () => {
  await photos([1, 2]);
  files.status = "done";
  stubClassification(async () => {
    await deleteReport("owner", "r");
    return "lab_panel";
  });

  await expect(processReport("r", reportUsage())).resolves.toBe(false);
  expect(edge.create).toHaveBeenCalledTimes(1);
  expect(files.saveResult).not.toHaveBeenCalled();
  expect(files.saved).toEqual([]);
});

test.each([true, false, "skipped"] as const)(
  "a reread includes a film without a lab in the result save (save result %s)",
  async (saved) => {
    await photos([1]);
    files.status = "done";
    files.rows[0]!.pageClasses = ["other"];
    stubClassification(() => "raw_image");
    files.saveResult.mockResolvedValueOnce(saved);

    await expect(processReport("r", reportUsage(), true)).resolves.toBe(saved !== false);
    expect(files.saveResult).toHaveBeenCalledTimes(1);
    expect(files.saveResult.mock.calls[0]![7]).toEqual([
      { id: "file-0", sha256: expect.any(String), pageClasses: ["raw_image"] },
    ]);
    expect(files.saved).toEqual([]);
  },
);

test("a second copy in the same upload is skipped before classification", async () => {
  await photos([1, 1]);
  const { calls, extracted } = stubClassification();
  await expect(processReport("r", reportUsage())).rejects.toBe(extractionError);
  expect(calls).toEqual([1]);
  expect(files.skipped.get("file-1")).toBe("duplicate");
  expect(extracted).toEqual([1]);
});

test("an identity photo is removed and the surrounding lab photos keep their order", async () => {
  await photos([1, 2, 3, 4]);
  const { extracted } = stubClassification(async (photo) => {
    if (photo === 2) await delay(50);
    return photo === 3 ? "identity_document" : "lab_panel";
  });
  await expect(processReport("r", reportUsage())).rejects.toBe(extractionError);
  expect(files.skipped.get("file-2")).toBe("identity");
  expect(files.remove).toHaveBeenCalledWith(["path-2"]);
  expect(extracted).toEqual([1, 2, 4]);
});

const tenPhotos = Array.from({ length: 10 }, (_, index) => index + 1);

test("classification of ten photos peaks at four concurrent calls", async () => {
  await photos(tenPhotos);
  const { calls, timing } = stubClassification(async () => {
    await delay(30);
    return "lab_panel";
  });
  await expect(processReport("r", reportUsage())).rejects.toBe(extractionError);
  expect(calls).toHaveLength(10);
  expect(timing.peak).toBe(4);
});

test.each([
  { rule: "a stop overrides an earlier network error", stop: 3, network: 2, save: null },
  { rule: "a stop overrides a later network error", stop: 2, network: 3, save: null },
  { rule: "a stop overrides a save error after identity removal", stop: 3, network: null, save: 2 },
  { rule: "identity removal follows a failed save", stop: 3, network: null, save: 1 },
  { rule: "a save error without a stop rejects the read", stop: null, network: null, save: 1 },
])("$rule", async ({ stop, network, save }) => {
  await photos([1, 2, 3, 4]);
  const identity = save === 1 ? 2 : 1;
  if (save !== null) files.saveErrors.set(`file-${save}`, files.saveError);
  const stopped = new ReadStoppedError("refusal");
  const errors = vi.spyOn(log, "error");
  onTestFinished(() => {
    errors.mockRestore();
  });
  stubClassification((photo) => {
    const index = photo - 1;
    if (index === network) throw new Error("Connection lost");
    if (index === stop) throw stopped;
    return index === identity ? "identity_document" : "lab_panel";
  });
  const expected = stop === null ? files.saveError : stopped;
  await expect(processReport("r", reportUsage())).rejects.toBe(expected);
  expect(stopped.name).toBe("ReadStoppedError");
  expect(files.skipped.get(`file-${identity}`)).toBe("identity");
  expect(files.remove).toHaveBeenCalledWith([`path-${identity}`]);
  if (save !== null && stop !== null) {
    expect(errors).toHaveBeenCalledWith("process_report report=r step=sort error=TypeError");
  }
});

function failFirstSave(error: Error) {
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
  onTestFinished(() => {
    vi.useRealTimers();
  });
  return new Promise<void>((resolve) => {
    files.saveResult.mockImplementationOnce(async () => {
      resolve();
      throw error;
    });
  });
}

async function expectFailedSave(run: () => Promise<boolean>) {
  const firstSave = failFirstSave(files.saveError);
  files.saveResult.mockRejectedValueOnce(files.saveError);
  const rejected = expect(run()).rejects.toBe(files.saveError);
  await Promise.race([firstSave, rejected]);
  await vi.advanceTimersByTimeAsync(1000);
  await rejected;
}

test("a report saves again after one second without another Claude call", async () => {
  await photos([1]);
  stubClassification(() => "raw_image");
  const firstSave = failFirstSave(files.saveError);
  const recovery = Date.now() + 1000;
  files.saveResult.mockImplementation(async () => {
    if (Date.now() < recovery) throw files.saveError;
    return true;
  });

  const result = Promise.allSettled([studyJob("save-outage")]);
  await firstSave;
  await vi.advanceTimersByTimeAsync(999);
  expect(files.saveResult).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(1);
  expect(files.saveResult).toHaveBeenCalledTimes(2);
  expect(await result).toEqual([{ status: "fulfilled", value: true }]);
  expect(edge.create).toHaveBeenCalledTimes(1);
});

test("losing the claim on the first report save rejects immediately without a retry", async () => {
  await photos([1]);
  stubClassification(() => "raw_image");
  const error = new ClaimLostError();
  const firstSave = failFirstSave(error);
  const result = studyJob("lost-save-claim").catch((reason: unknown) => reason);
  await firstSave;
  await vi.advanceTimersByTimeAsync(0);
  expect(await Promise.race([result, "pending"])).toBe(error);
  await vi.advanceTimersByTimeAsync(1000);
  expect(files.saveResult).toHaveBeenCalledTimes(1);
});

test("a retry after a link lookup error proposes a new match before saving", async () => {
  await photos([1]);
  files.rows[0]!.pageClasses = ["imaging_report"];
  const study = {
    page: 1,
    kind: "xray",
    bodyRegion: "Chest",
    performedAt: "2026-01-01",
    signedBy: null,
    findings: null,
    impression: null,
    familyHistory: null,
    measurements: [],
  };
  edge.create.mockResolvedValue({
    content: [{ type: "tool_use", name: "record_studies", input: { studies: [study] } }],
    usage: { input_tokens: 100, output_tokens: 10 },
  });
  const usage = reportUsage();
  const run = (attempts: number) =>
    processReport("r", usage, false, "job", false, { id: "links", attempts });
  await expectFailedSave(() => run(1));
  expect(files.near).toHaveBeenCalledTimes(1);

  const failure = new Error("Lookup failed");
  files.near.mockRejectedValueOnce(failure).mockRejectedValueOnce(failure);
  const rejected = expect(run(2)).rejects.toBe(failure);
  await vi.advanceTimersByTimeAsync(1000);
  await rejected;
  expect(files.saveResult).toHaveBeenCalledTimes(2);

  const date = "2026-01-02";
  files.near.mockResolvedValueOnce([{ id: "later", date, createdAt: new Date(date) }]);
  const visit = { date, studies: [{ ...study, performedAt: date }] };
  files.visits.mockResolvedValueOnce(new Map([["later", { visit }]]));
  await expect(run(3)).resolves.toBe(true);
  expect(files.links).toHaveBeenLastCalledWith("owner", [
    { earlierReportId: "r", laterReportId: "later", kind: "repeat" },
  ]);
  expect(files.links.mock.invocationCallOrder.at(-1)).toBeLessThan(
    files.saveResult.mock.invocationCallOrder.at(-1)!,
  );
  expect(files.downloads).toBe(1);
  expect(edge.create).toHaveBeenCalledTimes(1);
});

test("the first save relies on the transaction to discard a deleted account", async () => {
  await photos([1]);
  stubClassification(() => "raw_image");
  files.deleted.mockRejectedValueOnce(new Error("Standalone lookup failed"));
  files.saveResult.mockResolvedValueOnce(false);

  await expect(processReport("r", reportUsage())).resolves.toBe(false);
  expect(files.saveResult).toHaveBeenCalledTimes(1);
  expect(files.deleted).not.toHaveBeenCalled();
});

test.each([
  { field: "dateOfBirth", change: { dateOfBirth: "1960-01-01" } },
  { field: "sex", change: { sex: "male" } },
  { field: "ancestry", change: { ancestry: "south_asian" } },
])("changing $field after a failed save forces a new read", async ({ field, change }) => {
  await photos([1]);
  files.rows[0]!.pageClasses = ["lab_panel"];
  files.person = { dateOfBirth: "1988-01-01", sex: "female", ancestry: "unknown" };
  const extract = vi.fn(() => ({
    collectedAt: "2025-03-14",
    panels: [{ name: null, rows: [["Haemoglobin", 13.5, "g/dL", null, 1]] }],
  }));
  edge.create.mockImplementation(async ({ tools }: ToolRequest) => {
    const { name } = tools[0];
    return {
      content: name === "record_extraction" ? [{ type: "tool_use", name, input: extract() }] : [],
      stop_reason: "tool_use",
      usage: { input_tokens: 100, output_tokens: 10 },
    };
  });
  const usage = reportUsage();
  await expectFailedSave(() => studyJob(field, usage));
  expect(extract).toHaveBeenCalledTimes(1);

  files.person = { ...files.person, ...change };
  await expect(studyJob(field, usage, 2)).resolves.toBe(true);
  expect(extract).toHaveBeenCalledTimes(2);
  expect(files.downloads).toBe(2);
});

test("a job retries the final save without downloading or classifying the file again", async () => {
  await photos([1]);
  const { calls } = stubClassification(() => "raw_image");
  const usage = reportUsage();
  const run = (attempts: number) =>
    processReport("r", usage, false, "job", false, { id: "job", attempts });
  await expectFailedSave(() => run(1));
  expect(files.saveResult).toHaveBeenCalledTimes(2);
  expect(usage.classify).toMatchObject({ inputTokens: 100, outputTokens: 10 });
  const paid = structuredClone(usage);
  files.rows.push({ id: "extra", storagePath: "extra.pdf", mime: "application/pdf" });
  const info = vi.spyOn(log, "info");
  onTestFinished(() => info.mockRestore());

  await expect(run(2)).resolves.toBe(true);
  expect(info).toHaveBeenCalledExactlyOnceWith("process_report report=r step=save_kept job=job");
  expect(files.downloads).toBe(1);
  expect(calls).toEqual([1]);
  expect(edge.create).toHaveBeenCalledTimes(1);
  expect(files.saveResult).toHaveBeenCalledTimes(3);
  expect(files.saveResult.mock.calls[2]).toEqual(files.saveResult.mock.calls[0]);
  expect(usage).toEqual(paid);
});

test.each(["lost claim", "deleted account", "missing report"])(
  "a %s discards the pending report save",
  async (reason) => {
    await photos([1]);
    stubClassification(() => "raw_image");
    const usage = reportUsage();
    const run = (attempts: number) =>
      processReport("r", usage, false, "job", false, { id: reason, attempts });
    await expectFailedSave(() => run(1));

    if (reason === "lost claim") {
      const retry = jobClaim.run(
        async () => false,
        () => run(2),
      );
      await expect(retry).rejects.toBeInstanceOf(ClaimLostError);
    } else {
      if (reason === "deleted account") files.deleted.mockResolvedValueOnce(true);
      else files.saveResult.mockResolvedValueOnce(false);
      await expect(run(2)).resolves.toBe(false);
    }
    expect(files.downloads).toBe(1);

    await expect(run(3)).resolves.toBe(true);
    expect(files.downloads).toBe(2);
  },
);

test("two failed saves log both error names without their messages", async () => {
  await photos([1, 2, 3]);
  stubClassification();
  files.saveErrors.set("file-1", files.saveError);
  files.saveErrors.set("file-2", new RangeError("Second save failed"));
  const errors = vi.spyOn(log, "error");
  onTestFinished(() => errors.mockRestore());

  await expect(processReport("r", reportUsage())).rejects.toBe(files.saveError);
  expect(errors.mock.calls).toEqual([
    ["process_report report=r step=sort error=TypeError"],
    ["process_report report=r step=sort error=RangeError"],
  ]);
});

test("two initial connection failures stop classification before the third file", async () => {
  await photos([1, 2, 3]);
  const first = new Anthropic.APIConnectionTimeoutError();
  const { calls } = stubClassification((photo) => {
    if (photo === 1) throw first;
    throw new Anthropic.APIConnectionError({ cause: new Error("Offline") });
  });

  await expect(processReport("r", reportUsage())).rejects.toBe(first);
  expect(calls).toEqual([1, 2]);
  expect(files.downloads).toBe(2);
});

test("a successful classification between timeouts lets the next window run", async () => {
  await photos([1, 2, 3, 4, 5, 6]);
  const first = new Anthropic.APIConnectionTimeoutError();
  stubClassification((photo) => {
    if (photo === 2) throw first;
    if (photo === 4) throw new Anthropic.APIConnectionTimeoutError();
    if (photo === 5) throw new Error("Other failure");
    return photo === 6 ? "identity_document" : "lab_panel";
  });

  await expect(processReport("r", reportUsage())).rejects.toBe(first);
  expect(files.skipped.get("file-5")).toBe("identity");
});

test.each(["daily limit", "operator refusal", "outage"])(
  "a later %s finishes its window and preserves the earlier failure",
  async (stop) => {
    await photos([1, 2, 3, 4, 5, 6]);
    files.saveErrors.set("file-0", files.saveError);
    stubClassification((photo) => {
      if (photo === 2 && stop === "daily limit") throw new ReadStoppedError("daily_limit");
      if (photo === 2 && stop === "operator refusal") return "refusal";
      if (stop === "outage" && (photo === 2 || photo === 3)) {
        throw new Anthropic.APIConnectionTimeoutError();
      }
      return photo === 5 ? "identity_document" : "lab_panel";
    });

    await expect(processReport("r", reportUsage())).rejects.toBe(files.saveError);
    expect(files.skipped.get("file-4")).toBe("identity");
    expect(files.downloads).toBe(5);
    expect(edge.create).toHaveBeenCalledTimes(5);
  },
);

test("an operator refusal stops after its window with a tool refusal error", async () => {
  await photos([1, 2, 3, 4, 5, 6]);
  stubClassification((photo) => (photo === 2 ? "refusal" : "lab_panel"));

  await expect(processReport("r", reportUsage(), false, "operator")).rejects.toBeInstanceOf(
    ToolRefusalError,
  );
  expect(files.saved).toEqual(["file-0", "file-2", "file-3", "file-4"]);
  expect(files.downloads).toBe(5);
});

test("a refusal preserves usage from slower siblings and stops the next batch", async () => {
  await photos([1, 2, 3, 4, 5, 6]);
  const { calls } = stubClassification(async (photo) => {
    if (photo === 2) return "refusal";
    if (photo === 5) {
      await delay(50);
      return "identity_document";
    }
    return "lab_panel";
  });
  const usage = reportUsage();
  await expect(processReport("r", usage)).rejects.toThrow(
    "Claude declined the classify_pages call",
  );
  expect(usage.classify).toMatchObject({ inputTokens: 1500, outputTokens: 150 });
  expect(calls.sort()).toEqual([1, 2, 3, 4, 5]);
  expect(files.skipped.get("file-4")).toBe("identity");
});

test("ten 200 ms classifications finish in under 1500 ms", async () => {
  await photos(tenPhotos);
  const { calls, timing } = stubClassification(async () => {
    await delay(200);
    return "lab_panel";
  });
  await expect(processReport("r", reportUsage())).rejects.toBe(extractionError);
  const elapsed = timing.end - timing.start;
  process.stdout.write(`classify_ms=${Math.round(elapsed)}\n`);
  expect(calls).toHaveLength(10);
  expect(elapsed).toBeLessThan(1500);
});

test("a stored HEIC photo that sharp cannot decode returns 422", async () => {
  const raw = await readFile(new URL("../../../fixtures/heic/photo.heic", import.meta.url));
  files.rows.push({ id: "file-0", storagePath: "photo.heic", mime: "image/heic" });
  files.raw.set("photo.heic", raw);
  await expect(processReport("r", reportUsage())).rejects.toMatchObject({
    status: 422,
    message: "We could not open the photos. Upload JPEG or PNG photos.",
  });
});

test("an identity photo is marked before the next damaged photo causes a 422", async () => {
  await photos([1, 2, 3]);
  files.raw.set("path-2", Buffer.from("broken image"));
  const { calls } = stubClassification((n) => (n === 2 ? "identity_document" : "lab_panel"));
  await expect(processReport("r", reportUsage())).rejects.toMatchObject({
    status: 422,
    message: "We could not open the photos. Upload JPEG or PNG photos.",
  });
  expect(files.skipped.get("file-1")).toBe("identity");
  expect(calls).toEqual([1, 2]);
});

function stubStudies(
  answer: (photo: number) => Promise<object> = async (photo) => studyResult(photo),
) {
  for (const file of files.rows) file.pageClasses = ["imaging_report"];
  const active = { scan: 0, text: 0 };
  const overlaps = { scan: [] as number[], text: [] as number[] };
  edge.create.mockImplementation(async ({ tools, messages }: ToolRequest) => {
    const { name } = tools[0];
    if (name === "write_findings") {
      return {
        content: [{ type: "tool_use", name, input: { findings: [] } }],
        usage: { input_tokens: 1, output_tokens: 1 },
      };
    }
    expect(name).toBe("record_studies");
    const image = messages[0].content.find((block) => block.type === "image");
    const kind = image ? "scan" : "text";
    overlaps[kind].push(++active[kind]);
    try {
      const number = image ? await photoNumber(image.source.data) : 1;
      const input = await answer(number);
      return {
        content: [{ type: "tool_use", name, input }],
        stop_reason: "tool_use",
        usage: {
          input_tokens: 100 * number,
          cache_read_input_tokens: 10 * number,
          cache_creation_input_tokens: 2 * number,
          output_tokens: number,
        },
      };
    } finally {
      active[kind]--;
    }
  });
  return overlaps;
}

test("each study model finishes its first call before running its remaining calls in parallel", async () => {
  await photos([1, 2, 3]);
  const pdf = await readFile(new URL("../../../fixtures/two-pages.pdf", import.meta.url));
  const text = await keepPdfPages(pdf, [0]);
  for (const id of ["text-a", "text-b", "text-c"]) {
    files.rows.push({ id, storagePath: id, mime: "application/pdf" });
    files.raw.set(id, text);
  }
  const overlaps = stubStudies(async () => {
    await delay(10);
    return studyResult(1);
  });
  const usage = reportUsage();
  await processReport("r", usage);
  expect(usage.studyScans.outputTokens).toBe(6);
  expect(usage.studies.outputTokens).toBe(3);
  expect(overlaps.scan).toEqual([1, 1, 2]);
  expect(overlaps.text).toEqual([1, 1, 2]);
});

test("study reads for ten photos peak at four concurrent calls", async () => {
  await photos(tenPhotos);
  const overlaps = stubStudies();
  await processReport("r", reportUsage());
  expect(overlaps.scan).toHaveLength(10);
  expect(Math.max(...overlaps.scan)).toBe(4);
});

function studyResult(photo: number) {
  return {
    ageYears: [undefined, 42, 12][photo - 1],
    labName: `Fern Lab ${photo}`,
    studies: [
      {
        page: 1,
        kind: "ultrasound",
        bodyRegion: `Region ${photo}`,
        performedAt: "2025-03-14",
        signedBy: null,
        findings: null,
        impression: null,
        familyHistory: null,
        measurements: [["liver_length", 13, "cm", null]],
      },
    ],
  };
}

test("studies and labs keep file order and the first printed age wins when a later file finishes first", async () => {
  await photos([1, 2, 3]);
  const finished: number[] = [];
  stubStudies(async (photo) => {
    if (photo === 2) await delay(50);
    finished.push(photo);
    return studyResult(photo);
  });
  await processReport("r", reportUsage());
  const [, , , , , studies, , labs] = files.saveResult.mock.calls[0]!;
  expect(studies).toMatchObject(
    files.rows.map(({ id }, index) => ({
      study: { reportFileId: id, bodyRegion: `Region ${index + 1}` },
      measurements: [{ key: "liver_length", status: "optimal" }],
    })),
  );
  expect(labs).toEqual(files.rows.map(({ id }, i) => ({ id, labName: `Fern Lab ${i + 1}` })));
  expect(finished).toEqual([1, 3, 2]);
});

test("the engine receives the printed sample adequacy of a pathology report", async () => {
  const build = vi.spyOn(engine, "buildFindings");
  onTestFinished(() => build.mockRestore());
  await photos([1]);
  const study = {
    ...studyResult(1).studies[0]!,
    kind: "pathology",
    bodyRegion: "Breast",
    adequacy: "Insufficient material",
    result: "No mass.",
    measurements: [],
  };
  stubStudies(async () => ({ studies: [study] }));
  await processReport("r", reportUsage());
  expect(build.mock.calls[0]![0].studies).toMatchObject([
    { adequacy: study.adequacy, result: study.result },
  ]);
});

test("study usage sums all four token counts just as sequential reads do", async () => {
  await photos(tenPhotos);
  stubStudies();
  const usage = reportUsage();
  await processReport("r", usage);
  expect(usage.studyScans).toMatchObject({
    inputTokens: 5500,
    cachedInputTokens: 550,
    cacheWriteTokens: 110,
    outputTokens: 55,
  });
});

test("a failed study waits for sibling usage before rejecting and stops the next batch", async () => {
  await photos([1, 2, 3, 4, 5, 6]);
  const failure = new Error("Connection lost");
  const overlaps = stubStudies(async (photo) => {
    if (photo === 2) throw failure;
    if (photo === 5) await delay(50);
    return { studies: [] };
  });
  const usage = reportUsage();
  await expect(processReport("r", usage)).rejects.toBe(failure);
  expect(usage.studyScans).toMatchObject({
    inputTokens: 1300,
    cachedInputTokens: 130,
    cacheWriteTokens: 26,
    outputTokens: 13,
  });
  expect(overlaps.scan).toHaveLength(5);
});

test.each([
  { earlier: new Error("Connection lost"), later: new ReadStoppedError("refusal") },
  { earlier: new Error("Connection lost"), later: new ClaimLostError() },
  { earlier: new ReadStoppedError("refusal"), later: new ClaimLostError() },
])(
  "a later study's $later.name takes precedence over an earlier $earlier.name",
  async ({ earlier, later }) => {
    await photos([1, 2, 3]);
    stubStudies(async (photo) => {
      if (photo === 2) throw earlier;
      if (photo === 3) {
        await delay(10);
        throw later;
      }
      return { studies: [] };
    });
    await expect(processReport("r", reportUsage())).rejects.toBe(later);
  },
);

function studyJob(id: string, usage = reportUsage(), attempts = 1, operatorRetry = false) {
  return processReport("r", usage, false, "job", operatorRetry, { id, attempts });
}

function textPdfs(texts: (string | string[])[]) {
  const count = vi.spyOn(pdfTools, "pdfPageCount");
  const pages = vi.spyOn(pdfTools, "pdfPageTexts");
  const header = vi.spyOn(pdfTools, "renderPdfHeader").mockResolvedValue(Buffer.from("header"));
  onTestFinished(() => {
    count.mockRestore();
    pages.mockRestore();
    header.mockRestore();
  });
  for (const [index, text] of texts.entries()) {
    const id = `pdf-${index}`;
    files.rows.push({ id, storagePath: id, mime: "application/pdf" });
    files.raw.set(id, Buffer.from(`%PDF-${index}`));
    const pageTexts = Array.isArray(text) ? text : [text];
    count.mockResolvedValueOnce(pageTexts.length);
    pages.mockResolvedValueOnce(pageTexts);
  }
}

function photoPage(index: number) {
  return { mime: "image/jpeg", image: files.raw.get(`path-${index}`)! };
}

function scanCost(index: number) {
  const scan = reportUsage().studyScans;
  const pages = [{ page: photoPage(index), pageClass: "imaging_report" as const, pageIndex: 0 }];
  addUnrecordedCall(scan, toolRequest(...studyRequest(pages, scan)));
  return stepCostCents(scan);
}

function labCost(pages: ReportPage[]) {
  const usage = reportUsage();
  const steps = [
    extractionAllowance(pages, usage.extract),
    mappingAllowance(usage.map),
    { ...usage.narrative, unrecordedOutputTokens: 16_000 },
    { ...usage.findings, unrecordedOutputTokens: 16_000 },
  ];
  return steps.reduce((total, step) => total + stepCostCents(step), 0);
}

function firstCallCost() {
  const classify = classificationAllowance([photoPage(0)], reportUsage().classify);
  return stepCostCents(classify) + labCost([]);
}

test.each(["daily_limit", "month_limit"] as const)(
  "a new read stops before classification when the planned cost exceeds %s",
  async (reason) => {
    await photos([1]);
    stubClassification(() => "raw_image");
    const cost = firstCallCost();
    if (reason === "daily_limit") files.spentCents = 200 - cost + 0.001;
    else files.earlierCents = 400 - cost + 0.001;

    await expect(studyJob(reason)).rejects.toStrictEqual(new ReadStoppedError(reason));
    expect(edge.create).not.toHaveBeenCalled();
  },
);

test("a new film read just below both limits finishes after classification", async () => {
  await photos([1]);
  const { calls } = stubClassification(() => "raw_image");
  files.spentCents = 200 - firstCallCost() - 0.001;
  files.earlierCents = 200;

  await expect(studyJob("film")).resolves.toBe(true);
  expect(calls).toEqual([1]);
});

test("a new read includes the job's narrative model before classification", async () => {
  await photos([1]);
  stubClassification(() => "raw_image");
  files.spentCents = 200 - firstCallCost() - 0.001;
  const usage = reportUsage();
  usage.narrative.model = "claude-sonnet-5-5";

  await expect(studyJob("narrative-model", usage)).rejects.toStrictEqual(
    new ReadStoppedError("daily_limit"),
  );
  expect(edge.create).not.toHaveBeenCalled();
});

test("a retry can classify a film after an unrecorded call near the daily limit", async () => {
  await photos([1]);
  const { calls } = stubClassification(() => "raw_image");
  files.spentCents = 184;
  const usage = reportUsage();
  usage.classify.unrecordedCalls = 1;
  usage.classify.unrecordedOutputTokens = 16_000;

  await expect(studyJob("unrecorded", usage, 2)).resolves.toBe(true);
  expect(calls).toEqual([1]);
});

test("a smaller ID file is removed when the first file in its batch exceeds the cap", async () => {
  const large = Array.from({ length: 50 }, (_, i) => `Page ${i} ${"x".repeat(1000)}`);
  textPdfs(["Warmup", large, "ID page"]);
  files.spentCents = 180;
  const usage = reportUsage();
  usage.classify.outputTokens = 1;
  usage.classify.model = "claude-sonnet-5-5";
  const sent: string[] = [];
  edge.create.mockImplementation(async ({ messages }: ToolRequest) => {
    const block = messages[0].content[0];
    const text = block?.type === "text" ? block.text : "";
    sent.push(text);
    const pages = [text.includes("ID page") ? "identity_document" : "raw_image"];
    return {
      content: [{ type: "tool_use", name: "classify_pages", input: { pages } }],
      usage: { input_tokens: 100, output_tokens: 1 },
    };
  });

  await expect(studyJob("identity-after-limit", usage)).rejects.toStrictEqual(
    new ReadStoppedError("daily_limit"),
  );
  expect(sent).toEqual([expect.stringContaining("Warmup"), expect.stringContaining("ID page")]);
  expect(files.skipped.get("pdf-2")).toBe("identity");
  expect(files.remove).toHaveBeenCalledWith(["pdf-2"]);
});

test("a failed batch cost check keeps individual checks and later ID removal", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  onTestFinished(() => {
    vi.useRealTimers();
  });
  textPdfs(["Warmup", "ID one", "Second", "Third", "Fourth", "ID two"]);
  const offline = new Error("Spend query failed");
  files.listUserJobsLastDay
    .mockResolvedValueOnce([])
    .mockResolvedValueOnce([])
    .mockRejectedValueOnce(offline)
    .mockRejectedValueOnce(offline);
  const checks: number[] = [];
  edge.create.mockImplementation(async ({ messages }: ToolRequest) => {
    checks.push(files.listUserJobsLastDay.mock.calls.length);
    if (checks.length > 1) await setImmediate();
    const block = messages[0].content[0];
    const identity = block?.type === "text" && block.text.includes("ID ");
    const pages = [identity ? "identity_document" : "raw_image"];
    return {
      content: [{ type: "tool_use", name: "classify_pages", input: { pages } }],
      usage: { input_tokens: 100, output_tokens: 1 },
    };
  });

  const result = Promise.allSettled([studyJob("batch-spend-retry")]);
  await setImmediate();
  await vi.advanceTimersByTimeAsync(1000);
  expect(await result).toEqual([{ status: "fulfilled", value: true }]);
  expect(checks).toEqual([2, 5, 6, 7, 8, 9]);
  for (const id of ["pdf-1", "pdf-5"]) {
    expect(files.skipped.get(id)).toBe("identity");
    expect(files.remove).toHaveBeenCalledWith(expect.arrayContaining([id]));
  }
});

test("a classification batch shares the remaining daily allowance", async () => {
  textPdfs(["First", "Second", "Third"]);
  files.spentCents = 180;
  const usage = reportUsage();
  usage.classify.outputTokens = 1;
  usage.classify.model = "claude-sonnet-5-5";
  let calls = 0;
  edge.create.mockImplementation(async () => {
    const output = ++calls === 1 ? 1 : 15_000;
    await setImmediate();
    return {
      content: [{ type: "tool_use", name: "classify_pages", input: { pages: ["raw_image"] } }],
      usage: { input_tokens: 100, output_tokens: output },
    };
  });

  await expect(studyJob("classification-budget", usage)).rejects.toStrictEqual(
    new ReadStoppedError("daily_limit"),
  );
  expect(calls).toBe(2);
});

test.each([
  { limit: "daily", today: 180, earlier: 0 },
  { limit: "30-day", today: 0, earlier: 380 },
])("files classify one at a time near the $limit limit", async ({ today, earlier }) => {
  textPdfs(["First", "Second", "Third"]);
  files.spentCents = today;
  files.earlierCents = earlier;
  const usage = reportUsage();
  usage.classify.outputTokens = 1;
  usage.classify.model = "claude-sonnet-5-5";
  const overlaps: number[] = [];
  let active = 0;
  edge.create.mockImplementation(async () => {
    overlaps.push(++active);
    await setImmediate();
    active--;
    return {
      content: [{ type: "tool_use", name: "classify_pages", input: { pages: ["raw_image"] } }],
      usage: { input_tokens: 100, output_tokens: 1 },
    };
  });

  await expect(studyJob("classify-one-" + earlier, usage)).resolves.toBe(true);
  expect(overlaps).toEqual([1, 1, 1]);
  expect(usage.classify.inputTokens).toBe(300);
});

test("a job retry includes earlier attempts in the 30-day allowance", async () => {
  await photos([1]);
  const overlaps = stubStudies();
  files.earlierCents = 380;
  const usage = reportUsage();
  usage.studyScans.model = "claude-sonnet-5-5";
  usage.studyScans.outputTokens = 5000;

  await expect(studyJob("monthly-retry", usage, 2)).rejects.toStrictEqual(
    new ReadStoppedError("month_limit"),
  );
  expect(overlaps.scan).toEqual([]);
});

test("a study file with wide columns keeps its final line", async () => {
  textPdfs(["Scan report", "Left" + " ".repeat(30_000) + "Right\nFinal line"]);
  const overlaps = stubStudies();

  await expect(studyJob("wide-columns")).resolves.toBe(true);
  expect(overlaps.text).toEqual([1, 1]);
  const request = edge.create.mock.calls[1]![0] as ToolRequest;
  expect(request.messages[0].content[0]).toMatchObject({
    text: expect.stringContaining("Left  Right\nFinal line"),
  });
});

test("a page over 30,000 characters stops the read before any study request", async () => {
  textPdfs(["Scan report", "x".repeat(30_001)]);
  stubStudies();

  const result = await studyJob("study-page-length").catch((error: unknown) => error);

  expect(edge.create).not.toHaveBeenCalled();
  expect(result).toBeInstanceOf(AppError);
  expect(result).toMatchObject({
    status: 413,
    message:
      "One page has more than 30,000 characters. Upload photos of the pages instead of the PDF.",
  });
});

test("near the daily limit a job reads studies one at a time and stops before the next paid call", async () => {
  await photos([1, 2, 3, 4, 5, 6]);
  const usage = reportUsage();
  usage.studyScans.model = "claude-sonnet-5-5";
  const allowance = stepUsage(usage.studyScans.model);
  const page = { mime: "image/jpeg", image: files.raw.get("path-0")! };
  const request = studyRequest([{ page, pageClass: "imaging_report", pageIndex: 0 }], allowance);
  addUnrecordedCall(allowance, toolRequest(...request));
  files.spentCents = 199.9 - stepCostCents(allowance);
  const overlaps = stubStudies();
  await expect(studyJob("near-limit", usage)).rejects.toStrictEqual(
    new ReadStoppedError("daily_limit"),
  );
  expect(overlaps.scan).toEqual([1, 1, 1]);
  expect(usage.studyScans.outputTokens).toBe(6);
});

test("a job reads a large scan separately when the batch exceeds the daily allowance", async () => {
  files.spentCents = 120;
  await photos([1, 2]);
  const dir = await mkdtemp(join(tmpdir(), "mediwise-scans-"));
  onTestFinished(() => rm(dir, { recursive: true, force: true }));
  const input = fileURLToPath(new URL("../../../fixtures/two-pages.pdf", import.meta.url));
  const output = join(dir, "scans.pdf");
  await runPdfTool("pdfseparate", ["-f", "2", "-l", "2", input, join(dir, "page-%d.pdf")]);
  const scans = Array.from({ length: 21 }, () => join(dir, "page-2.pdf"));
  await runPdfTool("pdfunite", [...scans, output]);
  files.raw.set("scans", await readFile(output));
  const overlaps = stubStudies();
  files.rows.push({
    id: "scans",
    storagePath: "scans",
    mime: "application/pdf",
    pageClasses: scans.map(() => "imaging_report"),
  });
  await expect(studyJob("large-scan")).resolves.toBe(true);
  expect(overlaps.scan).toEqual([1, 1, 1]);
});

test.each([
  { rule: "a job far below the daily limit reads four studies in parallel", cents: 0, peak: 4 },
  {
    rule: "scans run one at a time when 130 cents cannot cover a validation retry for every scan",
    cents: 70,
    peak: 1,
  },
  {
    rule: "an operator retry near the daily limit reads four studies in parallel",
    cents: 199.9,
    peak: 4,
    retry: true,
  },
])("$rule", async ({ cents, peak, retry }) => {
  await photos([1, 2, 3, 4, 5]);
  files.spentCents = cents;
  const usage = reportUsage();
  usage.studyScans.model = "claude-sonnet-5-5";
  const overlaps = stubStudies();
  await expect(studyJob(`spend-${cents}`, usage, 1, retry)).resolves.toBe(true);
  expect(Math.max(...overlaps.scan)).toBe(peak);
});

test("a retry reads only missing studies and saves all studies in file order without counting usage twice", async () => {
  await photos([1, 2, 3, 4, 5, 6]);
  const usage = reportUsage();
  const failure = new Error("Connection lost");
  stubStudies(async (photo) => {
    if (photo === 2) throw failure;
    return studyResult(photo);
  });
  await expect(studyJob("retry", usage)).rejects.toBe(failure);

  const calls: number[] = [];
  stubStudies(async (photo) => {
    calls.push(photo);
    return studyResult(photo);
  });
  const retryUsage = structuredClone(usage);
  await expect(studyJob("retry", retryUsage, 2)).resolves.toBe(true);
  expect(calls.sort()).toEqual([2, 6]);
  expect(files.saveResult.mock.calls[0]![5]).toMatchObject(
    files.rows.map(({ id }, i) => ({ study: { reportFileId: id, bodyRegion: `Region ${i + 1}` } })),
  );
  expect(retryUsage.studyScans).toMatchObject({
    inputTokens: 2100,
    cachedInputTokens: 210,
    cacheWriteTokens: 42,
    outputTokens: 21,
    unrecordedCalls: 1,
  });
});

function deletionApp() {
  return new Hono<AuthEnv>()
    .use(async (c, next) => {
      c.set("userId", "owner");
      await next();
    })
    .route("/episodes", episodesRoutes)
    .route("/profiles", profilesRoutes)
    .onError(handleError);
}

async function labWithoutBirthDate(
  withStudy = false,
  age?: number,
  studyInput: ReturnType<typeof studyResult> | Record<string, never> = studyResult(1),
  rows = [["Sample A", 65, "ng/mL", null, 1]],
) {
  onTestFinished(() => purgePendingSaves("owner"));
  await photos(withStudy ? [1, 2] : [1]);
  files.rows[0]!.pageClasses = ["lab_panel"];
  if (withStudy) files.rows[1]!.pageClasses = ["imaging_report"];
  files.person = { sex: "male", ancestry: "unknown" };
  const calls: string[] = [];
  const inputs: Record<string, object> = {
    record_studies: studyInput,
    record_extraction: {
      age,
      panels: [{ name: null, rows }],
    },
    map_markers: { mappings: [{ index: 0, markerKey: "ferritin" }] },
  };
  edge.create.mockImplementation(async ({ tools }: ToolRequest) => {
    const { name } = tools[0];
    calls.push(name);
    return {
      content: [{ type: "tool_use", name, input: inputs[name] ?? {} }],
      usage: { input_tokens: 7, output_tokens: 5 },
    };
  });
  return calls;
}

test.each([
  { situation: "new read", left: 1, outcome: "refused", calls: [] },
  { situation: "study only", left: 30, outcome: "finishes", calls: ["record_studies"] },
  { situation: "scan and lab", left: 30, outcome: "refused", calls: [] },
  {
    situation: "cached extraction with only aliases",
    left: 10,
    outcome: "finishes",
    calls: ["write_narrative"],
  },
  { situation: "cached extraction with an alias miss", left: 10, outcome: "refused", calls: [] },
  { situation: "retry with everything cached", left: 0, outcome: "finishes", calls: [] },
  { situation: "operator retry", left: 0, outcome: "finishes", calls: ["classify_pages"] },
] as const)(
  "$situation with $left cents left ($outcome)",
  async ({ situation, left, outcome, calls }) => {
    const usage = reportUsage();
    const operator = situation === "operator retry";
    const cached = situation === "retry with everything cached";
    const aliasesOnly = situation === "cached extraction with only aliases";
    if (operator || situation === "new read") {
      await photos([1]);
      stubClassification(() => "raw_image");
      if (operator) files.earlierCents = 200;
    } else if (situation === "study only") {
      await photos([1]);
      stubStudies();
    } else if (situation === "scan and lab") {
      await labWithoutBirthDate(true, 42);
    } else if (cached) {
      await labWithoutBirthDate(false, 42);
      const failure = new Error("Visit lookup failed");
      files.earlier.mockRejectedValueOnce(failure);
      await expect(studyJob(situation, usage)).rejects.toBe(failure);
    } else {
      await labWithoutBirthDate();
      if (aliasesOnly) {
        const rows = [
          ["Serum Ferritin", 65, "ng/mL", null, 1],
          ["Adults", 30, "ng/mL", null, 1],
        ];
        const input = { panels: [{ name: null, rows }] };
        edge.create.mockResolvedValueOnce({
          content: [{ type: "tool_use", name: "record_extraction", input }],
          usage: { input_tokens: 7, output_tokens: 5 },
        });
      }
      await expectMissingAge("first");
      files.person.dateOfBirth = "1988-01-01";
      const headline = { section: "The headline", text: "One marker is in range.", citedKeys: [] };
      const input = { sentences: [headline] };
      edge.create.mockResolvedValueOnce({
        content: [{ type: "tool_use", name: "write_narrative", input }],
        usage: { input_tokens: 7, output_tokens: 5 },
      });
    }

    edge.create.mockClear();
    files.spentCents = 200 - left;
    const attempts = cached || situation === "study only" ? 2 : 1;
    const read = studyJob(situation, usage, attempts, operator);
    if (outcome === "finishes") await expect(read).resolves.toBe(true);
    else await expect(read).rejects.toStrictEqual(new ReadStoppedError("daily_limit"));
    expect(edge.create.mock.calls.map(([request]) => request.tools[0].name)).toEqual(calls);
    if (aliasesOnly) {
      expect(files.saveResult.mock.calls[0]![2]).toMatchObject([{ markerKey: "ferritin" }]);
    }
  },
);

test.each(["daily_limit", "month_limit"] as const)(
  "a scan and lab that exceed %s stop before the study call",
  async (reason) => {
    const calls = await labWithoutBirthDate(true, 42);
    const cost = scanCost(1) + labCost([photoPage(0)]);
    if (reason === "daily_limit") files.spentCents = 200 - cost + 0.001;
    else files.earlierCents = 400 - cost + 0.001;

    await expect(studyJob(reason)).rejects.toStrictEqual(new ReadStoppedError(reason));
    expect(calls).toEqual([]);
  },
);

test("a job with no prior spend reads all 13 scanned studies", async () => {
  await photos([...tenPhotos, 11, 12, 0.5]);
  const overlaps = stubStudies();

  await expect(studyJob("thirteen-scans")).resolves.toBe(true);
  expect(overlaps.scan).toHaveLength(13);
  expect(files.saveResult.mock.calls[0]![5]).toHaveLength(13);
});

test("a job checks the larger scan before it reads a smaller text study", async () => {
  textPdfs(["Study"]);
  await photos([1]);
  stubStudies();
  files.spentCents = 200 - scanCost(0) + 0.001;

  await expect(studyJob("largest-study")).rejects.toStrictEqual(
    new ReadStoppedError("daily_limit"),
  );
  expect(edge.create).not.toHaveBeenCalled();
});

test.each([true, false])(
  "30 lab photos with 25 cents left stop before extraction (classified=%s)",
  async (classified) => {
    await photos(Array.from({ length: 30 }, (_, i) => (i + 1) / 4));
    if (classified) {
      for (const file of files.rows) file.pageClasses = ["lab_panel"];
    }
    files.spentCents = 175;
    const { calls, extracted } = stubClassification();

    await expect(studyJob("large-lab")).rejects.toStrictEqual(new ReadStoppedError("daily_limit"));
    expect(calls).toHaveLength(classified ? 0 : 30);
    expect(extracted).toEqual([]);
    expect(edge.create).toHaveBeenCalledTimes(calls.length);
  },
);

test("two text studies without labs finish with 1.7 cents left", async () => {
  textPdfs(["First study", "Second study"]);
  const overlaps = stubStudies();
  files.spentCents = 198.3;

  await expect(studyJob("text-studies")).resolves.toBe(true);
  expect(overlaps.text).toHaveLength(2);
});

test("a retry near the cap reuses the paid scan and reads the lab", async () => {
  const calls = await labWithoutBirthDate(true, 42);
  const usage = reportUsage();
  const failure = new TypeError("Extraction unavailable");
  edge.create.mockResolvedValueOnce({
    content: [{ type: "tool_use", name: "record_studies", input: studyResult(1) }],
    usage: { input_tokens: 7, output_tokens: 5 },
  });
  edge.create.mockRejectedValueOnce(failure);
  await expect(studyJob("paid-scan", usage)).rejects.toBe(failure);
  files.spentCents = 170;

  await expect(studyJob("paid-scan", usage, 2)).resolves.toBe(true);
  expect(calls.slice(0, 2)).toEqual(["record_extraction", "map_markers"]);
});

const uncheckedPage = "1 of 1 markers sit in your calibrated ranges. We could not check 1 page.";
const twoUncheckedPages =
  "1 of 1 markers sit in your calibrated ranges. We could not check 2 pages.";

test.each([0, -1, 9])("a lab marker citing page %i covers the only lab page", async (page) => {
  const read = await readLabRows([["Ferritin", 65, "ng/mL", null, page]], [], {
    pageFiles: ["a"],
    vitals: [],
    hasStudies: false,
  });
  expect(read.output.verdict).toBe(
    "All 1 markers sit in your calibrated ranges. Nothing needs to move first.",
  );
});

test("a vital alone cannot cover the only lab page", async () => {
  const read = await readLabRows([["> 60 years", 20, "ng/mL", null, 1]], [], {
    pageFiles: ["a"],
    vitals: [{ rawName: "Pulse", markerKey: "pulse", value: 70, unit: "bpm" }],
    hasStudies: true,
  });
  expect(read.output.verdict).toContain("We could not check 1 page.");
});

test.each([
  { page: 1, expected: uncheckedPage },
  { page: 0, expected: twoUncheckedPages },
  { page: -1, expected: twoUncheckedPages },
  { page: 9, expected: twoUncheckedPages },
])("a marker citing page $page covers only a valid page of one PDF", async ({ page, expected }) => {
  const read = await readLabRows([["Ferritin", 65, "ng/mL", null, page]], [], {
    pageFiles: ["a", "a"],
    vitals: [],
    hasStudies: false,
  });
  expect(read.output.verdict).toBe(expected);
});

test("a retry after a missing page number still warns about the uncited page", async () => {
  const rows = [["Ferritin", 65, "ng/mL", null]];
  const input = { panels: [{ name: null, rows }] };
  edge.create.mockResolvedValueOnce({
    content: [{ type: "tool_use", name: "record_extraction", input }],
    usage: { input_tokens: 10, output_tokens: 10 },
  });
  const read = await readLabRows([["Ferritin", 65, "ng/mL", null, 2]], [], {
    pageFiles: ["a", "a"],
    vitals: [],
    hasStudies: false,
  });
  expect(read.output.verdict).toBe(uncheckedPage);
});

test("two markers on the same page cannot cover a second lab page", async () => {
  const read = await readLabRows(
    [
      ["Ferritin", 65, "ng/mL", null, 1],
      ["HbA1c", 5, "%", null, 1],
    ],
    [],
    { pageFiles: ["a", "a"], vitals: [], hasStudies: false },
  );
  expect(read.output.verdict).toContain("We could not check 1 page.");
});

test.each([
  { pageFiles: ["a", "b"], page: 1, expected: uncheckedPage },
  { pageFiles: ["a", "b"], page: 2, expected: uncheckedPage },
  { pageFiles: ["a", "b", "b"], page: 1, expected: twoUncheckedPages },
  { pageFiles: ["a", "a"], page: 2, expected: uncheckedPage },
  { pageFiles: ["a", "a"], page: 0, expected: twoUncheckedPages },
  { pageFiles: ["a", "a"], page: -1, expected: twoUncheckedPages },
  { pageFiles: ["a", "a"], page: 9, expected: twoUncheckedPages },
  { pageFiles: ["a", "b"], page: 9, expected: twoUncheckedPages },
])(
  "a marker on page $page covers only its cited lab page in $pageFiles",
  async ({ pageFiles, page, expected }) => {
    const read = await readLabRows([["Ferritin", 65, "ng/mL", null, page]], [], {
      pageFiles,
      vitals: [],
      hasStudies: false,
    });
    expect(read.output.verdict).toBe(expected);
  },
);

test.each([0, -1])(
  "a marker citing page %i cannot clear the empty first lab file",
  async (page) => {
    const read = await readLabRows(
      [
        ["Ferritin", 65, "ng/mL", null, 2],
        ["HbA1c", 5, "%", null, page],
      ],
      [],
      { pageFiles: ["a", "b"], vitals: [], hasStudies: false },
    );
    expect(read.markerRows).toMatchObject([{ reportFileId: "b" }, { reportFileId: null }]);
    expect(read.output.verdict).toContain("We could not check 1 page.");
  },
);

test("a population row leaves its lab file unchecked alongside an unread study page", async () => {
  const read = await readLabRows(
    [
      ["Ferritin", 65, "ng/mL", null, 1],
      ["> 60 years", 20, "ng/mL", null, 2],
    ],
    [],
    { pageFiles: ["a", "b"], vitals: [], hasStudies: true, uncheckedStudyPages: 1 },
  );
  expect(read.output.verdict).toBe(twoUncheckedPages);
});

test("a vital cannot cover the first lab file when only the second has a marker", async () => {
  const read = await readLabRows([["Ferritin", 65, "ng/mL", null, 2]], [], {
    pageFiles: ["a", "b"],
    vitals: [{ rawName: "Pulse", markerKey: "pulse", value: 70, unit: "bpm" }],
    hasStudies: true,
  });
  expect(read.output.verdict).toContain("We could not check 1 page.");
});

test("a job retry counts the empty lab file exactly once", async () => {
  await labWithoutBirthDate(true, 42);
  files.rows[1]!.pageClasses = ["lab_panel"];
  files.earlier.mockRejectedValueOnce(new Error("Visit lookup failed"));
  const usage = reportUsage();
  await expect(studyJob("empty-lab", usage)).rejects.toThrow("Visit lookup failed");
  await studyJob("empty-lab", usage, 2);
  expect(files.saveResult.mock.calls[0]![1].verdict).toBe(uncheckedPage);
});

test("a successful study read with no rows blocks the all-clear beside a scored lab", async () => {
  const input = studyResult(1);
  input.studies = [];
  await labWithoutBirthDate(true, 42, input);
  await processReport("r", reportUsage());
  expect(files.saveResult.mock.calls[0]![1].verdict).toBe(uncheckedPage);
});

test("a scan without a film cannot cancel an unchecked study page", async () => {
  await photos([1, 2]);
  stubStudies(async (photo) => (photo === 1 ? { studies: [] } : studyResult(2)));
  await processReport("r", reportUsage());
  expect(files.saveResult.mock.calls[0]![1].verdict).toBe(
    "Markers in your calibrated ranges: 1 of 1. Ask your doctor to read the full report. We could not check 1 page.",
  );
});

test("a film beside a scored lab blocks the all-clear", async () => {
  await labWithoutBirthDate(true, 42);
  files.rows[1]!.pageClasses = ["raw_image"];
  await processReport("r", reportUsage());
  expect(files.saveResult.mock.calls[0]![1]).toMatchObject({
    score: expect.any(Number),
    verdict: uncheckedPage,
  });
});

test.each(["other", "lab_panel"] as const)(
  "a lab PDF counts its unread second page classified as %s",
  async (pageClass) => {
    await labWithoutBirthDate(false, 42);
    const pdf = await readFile(new URL("../../../fixtures/two-pages.pdf", import.meta.url));
    files.rows[0]!.mime = "application/pdf";
    files.rows[0]!.pageClasses = ["lab_panel", pageClass];
    files.raw.set("path-0", pdf);
    await processReport("r", reportUsage());
    expect(files.saveResult.mock.calls[0]![1].verdict).toBe(uncheckedPage);
  },
);

test("a raw image inside a lab PDF blocks the all-clear", async () => {
  await labWithoutBirthDate(false, 42);
  const pdf = await readFile(new URL("../../../fixtures/two-pages.pdf", import.meta.url));
  files.rows[0]!.mime = "application/pdf";
  files.rows[0]!.pageClasses = ["lab_panel", "raw_image"];
  files.raw.set("path-0", pdf);
  await processReport("r", reportUsage());
  expect(files.saveResult.mock.calls[0]![1].verdict).toBe(uncheckedPage);
});

test("a scan in another file cannot cover a film inside a lab PDF", async () => {
  await labWithoutBirthDate(true, 42);
  const pdf = await readFile(new URL("../../../fixtures/two-pages.pdf", import.meta.url));
  files.rows[0]!.mime = "application/pdf";
  files.rows[0]!.pageClasses = ["lab_panel", "raw_image"];
  files.raw.set("path-0", pdf);
  await processReport("r", reportUsage());
  expect(files.saveResult.mock.calls[0]![1].verdict).toBe(uncheckedPage);
});

test.each(["xray", "ct", "mri", "ultrasound", "other", "ecg"])(
  "both pages of a separate film file remain unchecked beside a lab and a %s study",
  async (kind) => {
    const input = studyResult(1);
    input.studies[0]!.kind = kind;
    await labWithoutBirthDate(true, 42, input);
    const pdf = await readFile(new URL("../../../fixtures/two-pages.pdf", import.meta.url));
    files.rows.push({
      id: "film",
      storagePath: "film.pdf",
      mime: "application/pdf",
      pageClasses: ["raw_image", "raw_image"],
    });
    files.raw.set("film.pdf", pdf);
    await processReport("r", reportUsage());
    expect(files.saveResult.mock.calls[0]![1].verdict).toBe(twoUncheckedPages);
  },
);

test.each(["xray", "ct", "mri", "ultrasound", "other", "ecg"])(
  "a lab verdict counts the film even with a %s study in the same file",
  async (kind) => {
    const input = studyResult(1);
    input.studies[0]!.kind = kind;
    await labWithoutBirthDate(true, 42, input);
    files.rows[1]!.mime = "application/pdf";
    files.rows[1]!.pageClasses = ["imaging_report", "raw_image"];
    const pdf = await readFile(new URL("../../../fixtures/two-pages.pdf", import.meta.url));
    files.raw.set("path-1", pdf);
    await processReport("r", reportUsage());
    expect(files.saveResult.mock.calls[0]![1].verdict).toBe(uncheckedPage);
  },
);

test("an empty scan leaves both its page and its film unchecked beside a lab", async () => {
  const input = studyResult(1);
  input.studies[0]!.measurements = [];
  await labWithoutBirthDate(true, 42, input);
  files.rows.push({
    id: "film",
    storagePath: "film.jpg",
    mime: "image/jpeg",
    pageClasses: ["raw_image"],
  });
  files.raw.set("film.jpg", files.raw.get("path-0")!);
  await processReport("r", reportUsage());
  expect(files.saveResult.mock.calls[0]![1].verdict).toBe(twoUncheckedPages);
});

test("a study-only verdict counts both films in other files", async () => {
  await photos([2, 3, 4]);
  stubStudies(async () => studyResult(2));
  files.rows[1]!.pageClasses = ["raw_image"];
  files.rows[2]!.pageClasses = ["raw_image"];
  await processReport("r", reportUsage());
  expect(files.saveResult.mock.calls[0]![1].verdict).toBe(
    "Markers in your calibrated ranges: 1 of 1. Ask your doctor to read the full report. We could not check 2 pages.",
  );
});

test("a film file keeps a report available when the study read returns no rows", async () => {
  await photos([1, 2]);
  stubStudies(async () => ({ studies: [] }));
  files.rows[1]!.pageClasses = ["raw_image"];
  await processReport("r", reportUsage());
  expect(files.saveResult.mock.calls[0]![1]).toMatchObject({
    score: null,
    verdict:
      "We could not check any marker on this report against a calibrated range. We could not check 2 pages.",
  });
});

test("a scored report keeps the unreadable study page after a job retry", async () => {
  const calls = await labWithoutBirthDate(true, 42, {});
  files.earlier.mockRejectedValueOnce(new Error("Visit lookup failed"));
  const usage = reportUsage();
  await expect(studyJob("partial", usage)).rejects.toThrow("Visit lookup failed");
  await studyJob("partial", usage, 2);
  expect(calls.filter((name) => name === "record_studies")).toHaveLength(2);
  expect(files.saveResult.mock.calls[0]![1]).toMatchObject({
    score: expect.any(Number),
    verdict: "1 of 1 markers sit in your calibrated ranges. We could not check 1 page.",
  });
});

test("a study verdict keeps both the checked reading and the unreadable page", async () => {
  await photos([1, 2]);
  stubStudies(async (photo) => (photo === 1 ? {} : studyResult(2)));
  await processReport("r", reportUsage());
  expect(files.saveResult.mock.calls[0]![1].verdict).toBe(
    "Markers in your calibrated ranges: 1 of 1. Ask your doctor to read the full report. We could not check 1 page.",
  );
});

test.each([
  { name: "empty", input: { studies: [] } },
  { name: "invalid", input: {} },
])("a report with only $name study reads fails so the owner can retry", async ({ input }) => {
  await photos([1, 2]);
  stubStudies(async () => input);
  const read = processReport("r", reportUsage());
  await expect(read).rejects.toBeInstanceOf(AppError);
  await expect(read).rejects.toMatchObject(rereadFailure);
  expect(files.saveResult).not.toHaveBeenCalled();
});

test("an empty study reread cannot replace a done report without markers or studies", async () => {
  await photos([1]);
  files.status = "done";
  stubStudies(async () => ({ studies: [] }));
  await expect(processReport("r", reportUsage())).rejects.toMatchObject(rereadFailure);
  expect(files.saveResult).not.toHaveBeenCalled();
  expect(files.remove).not.toHaveBeenCalled();
});

test("a report keeps both empty study rows and counts both unchecked pages", async () => {
  await photos([1, 2]);
  stubStudies(async (photo) => ({
    studies: [{ ...studyResult(photo).studies[0]!, measurements: [] }],
  }));
  await processReport("r", reportUsage());
  expect(files.saveResult.mock.calls[0]![5]).toHaveLength(2);
  expect(files.saveResult.mock.calls[0]![1]).toMatchObject({
    score: null,
    verdict:
      "We could not check any marker on this report against a calibrated range. We could not check 2 pages.",
  });
});

function readLabRows(
  rows: (string | number | null)[][],
  mappings: { index: number; markerKey: string }[] = [],
  facts?: Parameters<typeof readReport>[4],
  sex: Parameters<typeof readReport>[2]["sex"] = "male",
) {
  edge.create.mockResolvedValueOnce({
    content: [
      { type: "tool_use", name: "record_extraction", input: { panels: [{ name: null, rows }] } },
    ],
    usage: { input_tokens: 10, output_tokens: 10 },
  });
  if (mappings.length) {
    edge.create.mockResolvedValueOnce({
      content: [{ type: "tool_use", name: "map_markers", input: { mappings } }],
      usage: { input_tokens: 10, output_tokens: 10 },
    });
  }
  edge.create.mockResolvedValue({ content: [], usage: { input_tokens: 1, output_tokens: 1 } });
  return readReport(
    "r",
    (facts?.pageFiles ?? ["lab"]).map(() => ({ text: "Blood panel" })),
    { dateOfBirth: "1988-01-01", sex, ancestry: "unknown" },
    reportUsage(),
    facts,
  );
}

test("a child's identical neutrophil percentages keep both statuses from different lab ranges", async () => {
  const read = await readLabRows(
    [
      ["Neutrophils", 65, "%", "40 - 70", 1],
      ["Neutrophils", 65, "%", "30 - 60", 1],
    ],
    [],
    { vitals: [], hasStudies: false, performedAt: "1998-01-01" },
  );
  expect(read.profile.ageYears).toBe(10);
  expect(read.markerRows).toMatchObject([
    { markerKey: "neutrophils_pct", value: 65, unit: "%", status: "optimal" },
    { markerKey: "neutrophils_pct", value: 65, unit: "%", status: "risk" },
  ]);
});

test.each([
  { name: "no range", row: ["Neutrophils", 6.8, "10^3/uL", null, 1] },
  { name: "in range", row: ["Neutrophils", 6.8, "10^3/uL", "2-7", 1], status: "optimal" },
  { name: "risk without range", row: ["Neutrophils", 15, "10^3/uL", null, 1], status: "risk" },
  { name: "sex-specific", range: "Female: 2.0-6.0, Male: 2.0-7.0" },
  { name: "unit digits", range: "2.0 - 6.0 10³/µL" },
  { name: "tiers", range: "Normal: 2-6, High: >6" },
  { name: "no digits", range: "See notes" },
  { name: "inside", range: "2-6", status: "optimal" },
  { name: "unknown lab status", other: ["Hemoglobin", 14, "other", "15-17", 1] },
  { name: "visible risk", other: ["Hemoglobin", 7, "g/dL", "13-17", 1], status: "optimal" },
  { name: "vital", measurement: ["systolic_bp", 110, "mmHg", "115-125"] },
  { name: "study", measurement: ["liver_length", 13, "cm", "10-12"] },
  { name: "text measurement", measurement: ["cbd_diameter", "8-9", "mm", "<7"] },
  { name: "no catalog range", measurement: ["p_axis", 65, "deg", "10-60"] },
  { name: "unknown measurement", unknown: true },
  { name: "child with only a printed range", age: 8, range: "2-5" },
  { name: "child scale", age: 8, row: ["Eosinophils", 4.5, "10^3/uL", "0-500", 1] },
  {
    name: "converted",
    row: ["Eosinophils", 504, "cells/cumm", null, 1],
    value: 0.504,
    status: "watch",
  },
  {
    name: "upper bound",
    row: ["Eosinophils", 504, "cells/cumm", "20-500", 1],
    value: 0.504,
    status: "watch",
  },
  {
    name: "lower bound",
    row: ["Neutrophils", 1996, "cells/cumm", "2000-7000", 1],
    value: 1.996,
    status: "watch",
  },
  {
    name: "basophils",
    row: ["Basophils", 104, "cells/cumm", "0-100", 1],
    value: 0.104,
    status: "watch",
  },
  {
    name: "explicit",
    row: ["Absolute eosinophil count", 504, "cells/cumm", null, 1],
    value: 0.5,
    status: "optimal",
  },
])("white cell assessment respects the printed range and scale ($name)", async (example) => {
  const row = example.row ?? ["Neutrophils", 4.2, "10^3/uL", example.range ?? "2-7", 1];
  const expected = { value: example.value ?? row[1], status: example.status ?? null };
  if (example.measurement) {
    const input = studyResult(1);
    const study = input.studies[0]!;
    if (example.measurement[0] === "systolic_bp") study.kind = "examination";
    if (example.measurement[0] === "p_axis") study.kind = "ecg";
    study.measurements = [example.measurement];
    await labWithoutBirthDate(true, 34, input, [row]);
    await processReport("r", reportUsage());
    const [, report, markers] = files.saveResult.mock.calls[0]!;
    expect(markers[0]).toMatchObject(expected);
    expect(report.verdict).not.toContain("Nothing needs to move first");
    return;
  }
  const read = await readLabRows(example.other ? [row, example.other] : [row], [], {
    vitals: [],
    hasStudies: false,
    performedAt: example.age === 8 ? "1996-01-01" : "2022-01-01",
    measurements: example.unknown ? [{ rawName: "Unknown", value: 3, doubtfulRange: true }] : [],
  });
  expect(read.markerRows[0]).toMatchObject(expected);
  expect(read.output.verdict.includes("Nothing needs to move first")).toBe(
    example.status === "optimal" && !example.other,
  );
});

const lymphocytes = ["Lymphocytes", 30, "%", null, 1];
const subtype = ["Lymphocytes (Abnormal)", 25, "%", null, 1];

test.each([
  { order: "last", rows: [lymphocytes, subtype] },
  { order: "first", rows: [subtype, lymphocytes] },
  { order: "alone", rows: [subtype] },
])("a lymphocyte subtype printed $order keeps a moved count unchecked", async ({ rows }) => {
  const read = await readLabRows([...rows, ["Neutrophils", 4.2, "10^3/uL", "2-7", 1]]);
  expect(read.markerRows).toContainEqual(
    expect.objectContaining({ markerKey: "neutrophils_abs", value: 4.2, status: null }),
  );
  expect(read.markerRows[0]).toMatchObject({ value: rows[0]![1], status: "optimal" });
  if (rows[0] === lymphocytes)
    expect(read.markerRows[1]).toMatchObject({ value: 25, status: null });
  expect(read.output.verdict).not.toContain("Nothing needs to move first");
});

test("reactive lymphocytes stay unchecked in storage but retain the verdict warning", async () => {
  const read = await readLabRows([
    ["Lymphocytes", 30, "%", null, 1],
    ["Lymphocytes (Reactive)", 60, "%", null, 1],
  ]);
  expect(read.markerRows).toMatchObject([
    { value: 30, status: "optimal" },
    { value: 60, status: null, calibratedLow: null, calibratedHigh: null },
  ]);
  expect(read.output.verdict).toContain(outsideAdvice);
});

test.each([
  ["Lymphocytes", 30, "Lymphocytes (Atypical)"],
  ["Neutrophils", 60, "Neutrophils (Band)"],
] as const)("%s keep a qualified repeat unchecked", async (name, value, qualified) => {
  const primary = [name, value, "%", null, 1];
  const repeat = [qualified, 3, "%", null, 1];
  const count = ["Neutrophils", 4.2, "10^3/uL", "2-7", 1];
  const read = await readLabRows([primary, repeat, count]);
  expect(read.markerRows).toMatchObject([
    { value, status: "optimal" },
    { value: 3, status: null, calibratedLow: null, calibratedHigh: null },
    { value: 4.2, status: null },
  ]);
  const flagged = await readLabRows([primary, [qualified, 3, "%", "0-2", 1], count]);
  expect(flagged.markerRows).toMatchObject([
    { value, status: "optimal" },
    { value: 3, status: null },
    { value: 4.2, status: null },
  ]);
  const reversed = await readLabRows([repeat, primary]);
  expect(reversed.markerRows[0]).toMatchObject({ value: 3, status: "risk" });
});

test("an abnormal hemoglobin repeat leaves a moved count unchecked", async () => {
  const read = await readLabRows([
    ["Hemoglobin", 14, "g/dL", null, 1],
    ["Hemoglobin", 9, "g/dL", null, 1],
    ["Neutrophils", 4.2, "10^3/uL", "2-7", 1],
  ]);
  expect(read.markerRows).toMatchObject([
    { markerKey: "hemoglobin", status: "optimal" },
    { markerKey: "neutrophils_abs", status: null },
  ]);
});

test("printed flags keep extra counts visible even without a catalog warning", async () => {
  const flagged = ["Neutrophils", 4.2, "10^3/uL", "2-4", 1];
  const normal = ["ANC", 5, "10^3/uL", null, 1];
  for (const rows of [
    [flagged, normal],
    [normal, flagged],
  ]) {
    const read = await readLabRows(rows);
    expect(read.markerRows).toMatchObject(
      rows.map((row) => ({ value: row[1], status: row === flagged ? null : "optimal" })),
    );
  }
  const read = await readLabRows([
    ["ANC", 4, "10^3/uL", null, 1],
    ["ANC", 6.5, "10^3/uL", "2-6", 1],
  ]);
  expect(read.markerRows).toMatchObject([{ value: 4 }, { value: 6.5 }]);
  const same = await readLabRows([
    ["ANC", 4.2, "10^3/uL", "2-6", 1],
    ["ANC", 4.2, "10^3/uL", "2-4", 1],
  ]);
  expect(same.markerRows).toMatchObject([{ value: 4.2, labRangeHigh: 4 }]);
});

test("an unchecked count stays visible beside the primary ANC in either order", async () => {
  const unchecked = ["Neutrophils", 6.8, "10^3/uL", null, 1];
  const normal = ["ANC", 5, "10^3/uL", null, 1];
  for (const rows of [
    [unchecked, normal],
    [normal, unchecked],
  ]) {
    const read = await readLabRows(rows);
    expect(read.output.markers).toMatchObject([{ value: 5, status: "optimal" }]);
    expect(read.markerRows).toMatchObject(
      rows.map((row) => ({
        markerKey: "neutrophils_abs",
        value: row[1],
        status: row === unchecked ? null : "optimal",
      })),
    );
  }
  const repeated = await readLabRows([unchecked, normal, unchecked]);
  expect(repeated.markerRows).toMatchObject([{ value: 6.8 }, { value: 5 }]);
});

test("a checked percentage stays primary beside an earlier unitless print", async () => {
  const read = await readLabRows([
    ["Neutrophils", 60, null, null, 1],
    ["Neutrophils", 60, "%", null, 1],
  ]);
  expect(read.output.markers).toMatchObject([{ value: 60, unit: "%", status: "optimal" }]);
  expect(read.markerRows).toMatchObject([
    { markerKey: "neutrophils_pct", value: 60, printedUnit: null, status: null },
    { markerKey: "neutrophils_pct", value: 60, printedUnit: "%", status: "optimal" },
  ]);
});

test("different abnormal white cell prints retain their own values and statuses", async () => {
  const low = ["Neutrophils", 800, "cells/cumm", null, 1];
  const high = ["Absolute neutrophil count", 12, "10^3/uL", null, 1];
  for (const rows of [
    [low, high],
    [high, low],
  ]) {
    const read = await readLabRows(rows);
    expect(read.markerRows).toMatchObject(
      rows.map((row) => ({
        markerKey: "neutrophils_abs",
        value: row === low ? 0.8 : 12,
        status: "risk",
      })),
    );
  }
  const normal = ["Neutrophils", 4.2, "10^3/uL", "2-7", 1];
  expect((await readLabRows([normal, high])).markerRows).toMatchObject([
    { value: 4.2, status: "optimal" },
    { value: 12, status: "risk" },
  ]);
  const normals = await readLabRows([normal, ["Neutrophils", 5, "10^3/uL", "2-7", 1]]);
  expect(normals.markerRows).toHaveLength(1);
  const equivalent = await readLabRows([low, ["ANC", 0.8, "10^3/uL", null, 1]]);
  expect(equivalent.markerRows).toHaveLength(1);
  for (const value of [812, 815]) {
    const rounded = await readLabRows([
      ["Neutrophils", value, "cells/cumm", null, 1],
      ["Absolute neutrophil count", value, "cells/cumm", null, 1],
    ]);
    expect(rounded.markerRows).toMatchObject([{ value: value / 1000, status: "risk" }]);
  }
  const percentages = await readLabRows([
    ["Neutrophils", 60, "%", null, 1],
    ["Neutrophils", 90, "%", null, 1],
  ]);
  expect(percentages.markerRows).toMatchObject([
    { value: 60, status: "optimal" },
    { value: 90, status: "risk" },
  ]);
});

test("a moved count outside its printed range is stored without a status", async () => {
  const read = await readLabRows([["Neutrophils", 4.2, "10^3/uL", "2 - 4", 1]]);
  expect(read.markerRows).toMatchObject([
    { markerKey: "neutrophils_abs", value: 4.2, status: null, calibratedLow: null },
  ]);
  expect(read.output.verdict).not.toContain("Nothing needs to move first");
});

test.each(["Heart rate", "HR"])("a lab %s can share the wrist pulse key", async (name) => {
  const read = await readLabRows(
    [
      [name, 76, "bpm", null, 1],
      ["Pulse", 77, "bpm", null, 1],
    ],
    [{ index: 0, markerKey: "pulse" }],
  );
  expect(read.markerRows).toMatchObject([{ markerKey: "pulse", value: 76 }]);
});

test("the mapping model cannot assign ECG keys to unknown lab tests", async () => {
  const read = await readLabRows(
    [
      ["Sample A", 76, "bpm", null, 1],
      ["Sample B", 420, "ms", null, 1],
    ],
    [
      { index: 0, markerKey: "heart_rate" },
      { index: 1, markerKey: "qtc_interval" },
    ],
  );
  expect(read.markerRows).toMatchObject([{ markerKey: null }, { markerKey: null }]);
  expect(read.output.score.coverage.measured).toBe(0);
});

test("a lab QTc keeps its ECG status and doctor advice", async () => {
  const rows = [
    ["Hemoglobin", 14, "g/dL", null, 1],
    ["QTc", 520, "ms", null, 1],
  ];
  const read = await readLabRows(rows);
  expect(read.markerRows[1]).toMatchObject({ markerKey: "qtc_interval", status: "risk" });
  expect(read.output.verdict).toContain(outsideAdvice);
});

const firstPressure = ["systolic_bp", 110, "mmHg", null];
const highPressure = ["systolic_bp", 160, "mmHg", null];
const outsideAdvice = "Ask your doctor about each other value outside its calibrated range.";

test.each([
  { readings: ["160*"], first: 160 },
  { readings: [110, 160], first: 110 },
])("lab BP readings $readings block the all-clear", async ({ readings, first }) => {
  const rows = [
    ["Hemoglobin", 14, "g/dL", null, 1],
    ...readings.map((value) => ["Systolic BP", value, "mmHg", null, 1]),
  ];
  const read = await readLabRows(rows);
  expect(read.markerRows).toMatchObject([
    { markerKey: "hemoglobin" },
    { markerKey: "systolic_bp", value: first },
  ]);
  expect(read.output.verdict).toContain(outsideAdvice);
});

test.each([
  {
    name: "printed BMI",
    groups: [
      [
        ["height", 170, "cm", null],
        ["weight", 72.2, "kg", null],
        ["bmi", 24.9, "kg/m²", null],
      ],
    ],
    advice: "All 1 markers sit in your calibrated ranges. Nothing needs to move first.",
  },
  {
    name: "repeat weight",
    groups: [
      [
        ["height", 170, "cm", null],
        ["weight", 65, "kg", null],
        ["weight", 110, "kg", null],
      ],
    ],
    advice: outsideAdvice,
  },
  {
    name: "unreadable height",
    groups: [
      [
        ["height", "170*", "cm", null],
        ["weight", 65, "kg", null],
      ],
    ],
    advice: "Markers that we could not check: 1.",
  },
  { name: "ECG", groups: [[["qtc_interval", 520, "ms", null]]], advice: outsideAdvice },
  { name: "scan", groups: [[["liver_length", 19, "cm", null]]], advice: outsideAdvice },
  { name: "one form", groups: [[firstPressure, highPressure]], advice: outsideAdvice },
  { name: "two forms", groups: [[firstPressure], [highPressure]], advice: outsideAdvice },
  {
    name: "flagged BP",
    groups: [[["systolic_bp", "160*", "mmHg", null]]],
    advice: "Markers that we could not check: 1.",
  },
])(
  "a mixed report includes readings from $name in its verdict",
  async ({ name, groups, advice }) => {
    const input = studyResult(1);
    input.studies = groups.map((measurements) => ({
      ...input.studies[0]!,
      kind: name === "ECG" ? "ecg" : name === "scan" ? "ultrasound" : "examination",
      measurements,
    }));
    await labWithoutBirthDate(true, 42, input);
    await processReport("r", reportUsage());
    const [, report, markers, , , studies] = files.saveResult.mock.calls[0]!;
    expect(report.verdict).toContain(advice);
    if (name === "one form" || name === "two forms") {
      expect(markers).toMatchObject([
        { markerKey: "ferritin" },
        { markerKey: "systolic_bp", value: 110 },
      ]);
      expect(studies).toMatchObject(groups.map(() => ({ measurements: [] })));
    }
    if (name === "flagged BP") {
      expect(studies).toMatchObject([{ measurements: [{ value: null, valueText: "160*" }] }]);
    }
  },
);

test.each([
  { name: "scan", measurements: [["liver_length", 13, "cm", null]], ageYears: 42 },
  { name: "scan with findings", measurements: [], ageYears: 42 },
  { name: "vitals", measurements: [firstPressure], ageYears: 42 },
  {
    name: "scan without age",
    measurements: [["liver_length", 13, "cm", null]],
    ageYears: undefined,
  },
])("a study-only report saves $name without a score", async ({ measurements, ageYears }) => {
  await photos([1]);
  stubStudies(async () => ({
    ageYears,
    studies: [{ ...studyResult(1).studies[0]!, findings: "Normal size", measurements }],
  }));
  await processReport("r", reportUsage());
  expect(files.saveResult.mock.calls[0]![1]).toMatchObject({
    verdict:
      ageYears !== undefined && measurements.length
        ? "Markers in your calibrated ranges: 1 of 1. Ask your doctor to read the full report."
        : "We could not check any marker on this report against a calibrated range.",
    score: null,
    tier: null,
    coverage: null,
    patterns: [],
    narrative: null,
  });
});

test("vitals without an age require a birth date and reuse the study after it is added", async () => {
  onTestFinished(() => purgePendingSaves("owner"));
  await photos([1]);
  const reads = stubStudies(async () => ({
    studies: [
      { ...studyResult(1).studies[0]!, kind: "examination", measurements: [firstPressure] },
    ],
  }));
  await expect(studyJob("vitals-missing-age")).rejects.toMatchObject({
    status: 422,
    message: "Add a date of birth to this profile. Then try again.",
  });
  files.person.dateOfBirth = "1988-01-01";
  await expect(studyJob("vitals-with-age")).resolves.toBe(true);
  expect(reads.scan).toHaveLength(1);
});

async function expectMissingAge(id: string) {
  const error = await studyJob(id).catch((reason: unknown) => reason);
  expect(error).toMatchObject({
    status: 422,
    message: "Add a date of birth to this profile. Then try again.",
  });
  await failReport("r", error, { id, attempts: 1 });
}

test("a missing age stops the read after extraction and before mapping", async () => {
  const calls = await labWithoutBirthDate();
  await expectMissingAge("first");
  expect(calls).toEqual(["record_extraction"]);
});

test("a retry keeps both classified labs when only the first has a saved copy", async () => {
  const calls = await labWithoutBirthDate(true);
  files.rows[0]!.sha256 = "hash";
  files.rows[1]!.sha256 = "other";
  files.rows[1]!.pageClasses = ["lab_panel"];
  await expectMissingAge("first");
  files.known = true;
  files.person.dateOfBirth = "1988-01-01";

  await expect(studyJob("second")).resolves.toBe(true);
  expect(calls.filter((name) => name === "record_extraction")).toHaveLength(1);
  expect(files.skipped.size).toBe(0);
  expect(files.saveResult.mock.calls[0]![2]).toMatchObject([{ reportFileId: "file-0" }]);
});

test("a printed age allows mapping without a birth date", async () => {
  const calls = await labWithoutBirthDate(false, 42);
  await expect(studyJob("printed")).resolves.toBe(true);
  expect(calls.slice(0, 2)).toEqual(["record_extraction", "map_markers"]);
});

test.each([
  { withStudy: false, left: 25 },
  { withStudy: true, left: 30 },
])(
  "adding a birth date lets a new job reuse reads and map once with $left cents left",
  async ({ withStudy, left }) => {
    const calls = await labWithoutBirthDate(withStudy);
    await expectMissingAge("first");
    files.spentCents = 200 - left;
    files.person = { dateOfBirth: "1988-01-01", sex: "female", ancestry: "south_asian" };
    const usage = reportUsage();
    await expect(studyJob("second", usage)).resolves.toBe(true);
    expect(calls.filter((name) => name === "record_extraction")).toHaveLength(1);
    expect(calls.filter((name) => name === "record_studies")).toHaveLength(withStudy ? 1 : 0);
    expect(calls.filter((name) => name === "map_markers")).toHaveLength(1);
    expect(usage.extract.inputTokens).toBe(0);
    expect(usage.studyScans.inputTokens).toBe(0);
    expect(files.saveResult.mock.calls[0]![2]).toMatchObject([{ markerKey: "ferritin" }]);
    expect(files.saveResult.mock.calls[0]![5]).toHaveLength(withStudy ? 1 : 0);
  },
);

test("another job without an age pays nothing and keeps the reads for a later job", async () => {
  const calls = await labWithoutBirthDate(true);
  await expectMissingAge("first");
  calls.length = 0;
  await expectMissingAge("second");
  expect(calls).toEqual([]);
  files.person.dateOfBirth = "1988-01-01";
  await expect(studyJob("third")).resolves.toBe(true);
  expect(calls[0]).toBe("map_markers");
});

test("deleting another report in the same profile keeps reads waiting for a birth date", async () => {
  const calls = await labWithoutBirthDate(true);
  await expectMissingAge("first");
  await deleteReport("owner", "other");
  files.person.dateOfBirth = "1988-01-01";
  await expect(studyJob("second")).resolves.toBe(true);
  expect(calls.filter((name) => name === "record_extraction")).toHaveLength(1);
  expect(calls.filter((name) => name === "record_studies")).toHaveLength(1);
});

test.each(["report deletion", "profile deletion", "account purge", "one hour"])(
  "a job repeats the reads after %s while waiting for a birth date",
  async (event) => {
    const calls = await labWithoutBirthDate(true);
    if (event === "one hour") {
      vi.useFakeTimers({ toFake: ["setTimeout"] });
      onTestFinished(() => {
        vi.useRealTimers();
      });
    }
    await expectMissingAge("first");
    expect(calls).toEqual(["record_studies", "record_extraction"]);
    if (event === "report deletion") await deleteReport("owner", "r");
    if (event === "profile deletion") await deleteTestProfile();
    if (event === "account purge") purgePendingSaves("owner");
    if (event === "one hour") vi.advanceTimersByTime(3_600_000);
    calls.length = 0;
    files.person.dateOfBirth = "1988-01-01";
    await expect(studyJob("second")).resolves.toBe(true);
    expect(calls.slice(0, 3)).toEqual(["record_studies", "record_extraction", "map_markers"]);
  },
);

test.each([
  "visit lookup",
  "marker mapping",
  "profile edit",
  "another report deletion",
  "episode deletion",
  "another profile deletion",
])("a lab retry after %s repeats extraction only if the profile changed", async (scenario) => {
  await photos([1]);
  files.rows[0]!.pageClasses = ["lab_panel"];
  files.person = { dateOfBirth: "1988-01-01", ancestry: "unknown" };
  const failure = new Error("Read failed");
  let failMapping = scenario === "marker mapping";
  if (!failMapping) files.earlier.mockRejectedValueOnce(failure);
  const calls: string[] = [];
  edge.create.mockImplementation(async ({ tools }: ToolRequest) => {
    const { name } = tools[0];
    calls.push(name);
    if (name === "map_markers" && failMapping) {
      failMapping = false;
      throw failure;
    }
    const input =
      name === "record_extraction"
        ? { panels: [{ name: null, rows: [["Sample A", 65, "ng/mL", null, 1]] }] }
        : { mappings: [{ index: 0, markerKey: "ferritin" }] };
    return {
      content: [{ type: "tool_use", name, input }],
      usage: { input_tokens: 7, output_tokens: 5 },
    };
  });

  const usage = reportUsage();
  await expect(studyJob(scenario, usage)).rejects.toBe(failure);
  expect(usage.extract).toMatchObject({ inputTokens: 7, outputTokens: 5 });
  if (scenario === "profile edit") files.person.ancestry = "south_asian";
  const paid = [...calls];
  if (scenario === "visit lookup") files.spentCents = 200;
  if (scenario === "another report deletion") await deleteReport("owner", "other");
  if (scenario === "episode deletion" || scenario === "another profile deletion") {
    const resource = scenario === "episode deletion" ? "episodes" : "profiles";
    const path = `/${resource}/6a1d7b9f-7d2b-4b4a-8d54-3d2a8d4f3b21`;
    expect((await deletionApp().request(path, { method: "DELETE" })).status).toBe(204);
  }
  const retryUsage = structuredClone(usage);
  await expect(studyJob(scenario, retryUsage, 2)).resolves.toBe(true);
  if (scenario !== "marker mapping" && scenario !== "profile edit") expect(calls).toEqual(paid);
  const count = scenario === "profile edit" ? 2 : 1;
  expect(calls.filter((name) => name === "record_extraction")).toHaveLength(count);
  const mappings = calls.filter((name) => name === "map_markers");
  expect(mappings).toHaveLength(scenario === "marker mapping" ? 2 : count);
  expect(calls.filter((name) => name === "write_narrative")).toHaveLength(2 * count);
  expect(files.saveResult.mock.calls[0]![1]).toMatchObject({ narrative: null });
  expect(retryUsage.extract).toMatchObject({ inputTokens: 7 * count, outputTokens: 5 * count });
  expect(files.saveResult.mock.calls[0]![2]).toMatchObject([
    {
      reportFileId: "file-0",
      rawName: "Sample A",
      markerKey: "ferritin",
      value: 65,
      unit: "ng/mL",
    },
  ]);
});

test("the daily limit marks the narrative failed before the SDK request", async () => {
  await photos([1]);
  files.rows[0]!.pageClasses = ["lab_panel"];
  files.person = { dateOfBirth: "1988-01-01", sex: "male", ancestry: "unknown" };
  edge.create.mockImplementationOnce(async () => {
    files.spentCents = 200;
    const input = { panels: [{ name: null, rows: [["ESR", 18, "mm/hr", null, 1]] }] };
    return {
      content: [{ type: "tool_use", name: "record_extraction", input }],
      usage: { input_tokens: 7, output_tokens: 5 },
    };
  });

  await expect(studyJob("narrative-limit")).resolves.toBe(true);
  expect(edge.create).toHaveBeenCalledTimes(1);
  expect(files.saveResult.mock.calls[0]![1]).toMatchObject({
    narrative: null,
    narrativeStatus: "failed",
  });
});

test("a lab with no keys to cite skips the narrative without a failure", async () => {
  await photos([1]);
  files.rows[0]!.pageClasses = ["lab_panel"];
  files.person = { dateOfBirth: "1988-01-01", sex: "male", ancestry: "unknown" };
  const calls: string[] = [];
  edge.create.mockImplementation(async ({ tools }: ToolRequest) => {
    const { name } = tools[0];
    calls.push(name);
    const input =
      name === "record_extraction"
        ? { panels: [{ name: null, rows: [["Sample A", 65, "ng/mL", null, 1]] }] }
        : { mappings: [] };
    return {
      content: [{ type: "tool_use", name, input }],
      usage: { input_tokens: 7, output_tokens: 5 },
    };
  });

  await expect(studyJob("no-keys")).resolves.toBe(true);
  expect(calls).not.toContain("write_narrative");
  expect(files.saveResult.mock.calls[0]![1]).toMatchObject({
    narrative: null,
    narrativeStatus: null,
  });
});

test("an undated report keeps the narrative and marker status across a birthday", async () => {
  await photos([1]);
  files.rows[0]!.pageClasses = ["lab_panel"];
  files.person = { dateOfBirth: "1975-03-16", sex: "male", ancestry: "unknown" };
  vi.useFakeTimers({ toFake: ["Date"] });
  onTestFinished(() => {
    vi.useRealTimers();
  });
  vi.setSystemTime(new Date("2025-03-15T23:59:59Z"));
  const text = "Your ESR has watch status.";
  const calls: string[] = [];
  edge.create.mockImplementation(async ({ tools }: ToolRequest) => {
    const { name } = tools[0];
    calls.push(name);
    const input =
      name === "record_extraction"
        ? { panels: [{ name: null, rows: [["ESR", 18, "mm/hr", null, 1]] }] }
        : { sentences: [{ section: "The headline", text, citedKeys: ["esr"] }] };
    return {
      content: [{ type: "tool_use", name, input }],
      usage: { input_tokens: 7, output_tokens: 5 },
    };
  });
  const failure = new Error("Visit lookup failed");
  files.earlier.mockRejectedValueOnce(failure);
  const usage = reportUsage();
  await expect(studyJob("birthday", usage)).rejects.toBe(failure);

  vi.setSystemTime(new Date("2025-03-16T00:00:01Z"));
  await expect(studyJob("birthday", usage, 2)).resolves.toBe(true);
  expect(calls).toEqual(["record_extraction", "write_narrative"]);
  const [, report, markers] = files.saveResult.mock.calls[0]!;
  expect(report.collectedAt).toBeNull();
  expect(report.narrative.sections[0].sentences).toEqual([{ text, markerKeys: ["esr"] }]);
  expect(markers).toMatchObject([{ markerKey: "esr", status: "watch", calibratedHigh: 15 }]);
});

test.each([
  ["unchanged inputs", []],
  ["new visit", ["write_findings"]],
  ["deleted earlier report", ["write_findings"]],
  ["earlier report deleted during write_findings", ["write_findings"]],
  ["deleted unrelated sibling", []],
  ["profile edit", ["map_markers", "write_narrative", "write_findings"]],
  ["write_narrative", ["write_narrative"]],
  ["write_findings", ["write_findings"]],
] as const)(
  "a retry after save eviction repeats only the necessary calls for %s",
  async (scenario, expected) => {
    await photos([1, 2]);
    const duringWrite = scenario === "earlier report deleted during write_findings";
    const deleted = scenario === "deleted earlier report" || duringWrite;
    if (!deleted) files.rows[0]!.pageClasses = ["lab_panel"];
    files.rows[1]!.pageClasses = ["imaging_report"];
    files.person = { dateOfBirth: "1988-01-01", sex: "male", ancestry: "unknown" };
    const study = {
      ...studyResult(1).studies[0]!,
      impression: "A mass lesion in the right kidney.",
      measurements: [],
    };
    const body = "The scan report prints this line.";
    const headline = { section: "The headline", text: "One marker is in range.", citedKeys: [] };
    const calls: string[] = [];
    let retry = false;
    edge.create.mockImplementation(async ({ tools }: ToolRequest) => {
      const { name } = tools[0];
      calls.push(name);
      if (!retry && duringWrite && name === "write_findings") {
        await deleteReport("owner", "earlier");
      }
      if (!retry && scenario === name) {
        throw new Anthropic.RateLimitError(429, {}, "Too many requests", new Headers());
      }
      const inputs: Record<string, object> = {
        classify_pages: { pages: ["lab_panel"] },
        record_studies: { studies: [study] },
        record_extraction: { panels: [{ name: null, rows: [["Sample A", 5.2, "%", null, 1]] }] },
        map_markers: { mappings: [{ index: 0, markerKey: "hba1c" }] },
        write_narrative: { sentences: [headline] },
        write_findings: {
          findings: [
            { number: 1, body, citedKeys: ["study_1"] },
            { number: 2, body: "HbA1c fell.", citedKeys: ["hba1c"] },
          ],
        },
      };
      return {
        content: [{ type: "tool_use", name, input: inputs[name] }],
        usage: { input_tokens: 7, output_tokens: 5 },
      };
    });

    const earlier = {
      date: "2024-03-14",
      labName: null,
      markers: [{ markerKey: "hba1c", value: 9, unit: "%", status: "risk" }],
      studies: [],
    };
    if (deleted) files.earlier.mockResolvedValueOnce([earlier]);
    if (scenario === "deleted unrelated sibling") {
      files.earlier.mockResolvedValueOnce([{ ...earlier, markers: [] }]);
    }
    const usage = reportUsage();
    await expectFailedSave(() => studyJob(scenario, usage));
    if (scenario === "write_findings") expect(usage.findings).toMatchObject({ failed: 1 });
    if (scenario === "write_narrative") {
      expect(files.saveResult.mock.calls[0]![1]).toMatchObject({ narrativeStatus: "failed" });
    }
    if (deleted) {
      expect(files.saveResult.mock.calls[0]![6][1]).toMatchObject({
        kind: "change",
        title: expect.stringContaining("9 %"),
      });
      expect(calls).toEqual([
        "classify_pages",
        "record_studies",
        "record_extraction",
        "map_markers",
        "write_narrative",
        "write_findings",
      ]);
      if (!duringWrite) {
        expect(pendingSave("findings", scenario, "r").value).toBeDefined();
        await deleteReport("owner", "earlier");
      }
      expect(pendingSave("report", scenario, "r").value).toBeUndefined();
      expect(pendingSave("findings", scenario, "r").value).toBeUndefined();
      expect(JSON.stringify(pendingSave("studies", scenario, "r").value)).not.toContain("9 %");
    } else if (scenario === "deleted unrelated sibling") {
      await deleteReport("owner", "sibling");
    } else {
      pendingSave("report", scenario, "r").drop();
    }
    if (scenario === "profile edit") files.person.ancestry = "south_asian";
    if (scenario === "new visit") files.earlier.mockResolvedValueOnce([earlier]);
    const paid = ["map_markers", "write_narrative", "write_findings"];
    expect(calls.filter((name) => paid.includes(name))).toEqual(paid);
    calls.length = 0;
    retry = true;
    await expect(studyJob(scenario, usage, 2)).resolves.toBe(true);
    expect(usage.findings).not.toHaveProperty("failed");
    expect(calls.filter((name) => paid.includes(name))).toEqual(expected);
    const [, report, markers, , , studies, findings] = files.saveResult.mock.calls[2]!;
    expect(markers[0].markerKey).toBe("hba1c");
    expect(report.narrativeStatus).toBe("done");
    expect(report.narrative.sections[0].sentences).toContainEqual({
      text: headline.text,
      markerKeys: [],
    });
    expect(findings[0]).toMatchObject({
      body: expect.stringContaining(body),
      citedStudyIds: [studies[0].study.id],
    });
    if (deleted) {
      expect(calls).toEqual(expected);
      expect(findings).toHaveLength(1);
      expect(JSON.stringify(findings)).not.toContain("9 %");
    }
    if (scenario === "new visit") expect(findings[1].kind).toBe("change");
    if (scenario === "unchanged inputs") {
      expect(findings).toEqual(files.saveResult.mock.calls[0]![6]);
    }
  },
);

test("a profile edit discards partial study reads before the same job retries", async () => {
  await photos([1, 2, 3]);
  files.person = { ancestry: "unknown" };
  stubStudies(async (photo) => {
    if (photo === 2) throw new Error("Connection lost");
    return studyResult(photo);
  });
  await expect(studyJob("edited")).rejects.toThrow("Connection lost");

  files.person = { ancestry: "south_asian" };
  const reads = stubStudies();
  await expect(studyJob("edited", reportUsage(), 2)).resolves.toBe(true);
  expect(reads.scan).toHaveLength(3);
});

test("a different job reads every study again after a failed job", async () => {
  await photos([1, 2, 3]);
  stubStudies(async (photo) => {
    if (photo === 2) throw new Error("Connection lost");
    return studyResult(photo);
  });
  await expect(studyJob("failed")).rejects.toThrow("Connection lost");
  const overlaps = stubStudies();
  await expect(studyJob("different")).resolves.toBe(true);
  expect(overlaps.scan).toHaveLength(3);
});

test("a retry after one hour reads every study again", async () => {
  await photos([1, 2, 3]);
  vi.useFakeTimers({ toFake: ["setTimeout"] });
  onTestFinished(() => {
    vi.useRealTimers();
  });
  stubStudies(async (photo) => {
    if (photo === 2) throw new Error("Connection lost");
    return studyResult(photo);
  });
  await expect(studyJob("expired")).rejects.toThrow("Connection lost");
  vi.advanceTimersByTime(3_600_000);
  const overlaps = stubStudies();
  await expect(studyJob("expired", reportUsage(), 2)).resolves.toBe(true);
  expect(overlaps.scan).toHaveLength(3);
});

test("deleting a report discards its study reads and pending save", async () => {
  await photos([1]);
  const reads = stubStudies(async (photo) => studyResult(photo));
  const usage = reportUsage();
  await expectFailedSave(() => studyJob("deleted-report", usage));
  expect(reads.scan).toHaveLength(1);

  await deleteReport("owner", "r");
  await expect(studyJob("deleted-report", usage, 2)).resolves.toBe(true);
  expect(reads.scan).toHaveLength(2);
  expect(files.downloads).toBe(2);
});

async function deleteTestProfile() {
  const app = deletionApp();
  const response = await app.request(`/profiles/${files.profileId}`, { method: "DELETE" });
  expect(response.status).toBe(204);
}

test("profile deletion during a read discards the study and pending save", async () => {
  await photos([1]);
  let deleted = false;
  const reads = stubStudies(async (photo) => {
    if (!deleted) {
      await deleteTestProfile();
      deleted = true;
    }
    return studyResult(photo);
  });
  const usage = reportUsage();
  await expectFailedSave(() => studyJob("deleted-profile", usage));
  expect(deleted).toBe(true);
  expect(reads.scan).toHaveLength(1);

  await expect(studyJob("deleted-profile", usage, 2)).resolves.toBe(true);
  expect(reads.scan).toHaveLength(2);
  expect(files.downloads).toBe(2);
});

test("a report deletion in another profile keeps the save for the last link retry", async () => {
  await photos([1]);
  const reads = stubStudies(async (photo) => studyResult(photo));
  const usage = reportUsage();
  await expectFailedSave(() => studyJob("replay", usage, 2));
  await deleteReport("owner", "other-profile-report");
  edge.create.mockClear();
  files.near.mockClear().mockRejectedValueOnce(new Error("Lookup failed"));

  const retry = studyJob("replay", usage, 3);
  await vi.advanceTimersByTimeAsync(999);
  expect(files.near).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(1);
  await expect(retry).resolves.toBe(true);
  expect(files.near).toHaveBeenCalledTimes(2);
  expect(files.saveResult).toHaveBeenCalledTimes(3);
  expect(files.downloads).toBe(1);
  expect(edge.create).not.toHaveBeenCalled();

  await expect(studyJob("replay")).resolves.toBe(true);
  expect(reads.scan).toHaveLength(2);
});

test("claim loss on a kept link lookup rejects immediately without a retry", async () => {
  await photos([1]);
  stubStudies(async (photo) => studyResult(photo));
  await expectFailedSave(() => studyJob("lost-link-claim"));
  const error = new ClaimLostError();
  files.near.mockClear().mockRejectedValueOnce(error);
  const retry = studyJob("lost-link-claim", reportUsage(), 2).catch((reason: unknown) => reason);
  await vi.advanceTimersByTimeAsync(0);
  expect(await Promise.race([retry, "pending"])).toBe(error);
  await vi.advanceTimersByTimeAsync(1000);
  expect(files.near).toHaveBeenCalledTimes(1);
  expect(files.saveResult).toHaveBeenCalledTimes(2);
});

test("a successful job drops its saved study results", async () => {
  await photos([1, 2, 3]);
  const overlaps = stubStudies(async (photo) => studyResult(photo));
  await expect(studyJob("completed")).resolves.toBe(true);
  await expect(studyJob("completed", reportUsage(), 2)).resolves.toBe(true);
  expect(overlaps.scan).toHaveLength(6);
});

test.each(["read", "replay"])("a stale %s rebuilds without another Claude call", async (step) => {
  await photos([1]);
  files.rows[0]!.pageClasses = ["lab_panel"];
  files.person = { dateOfBirth: "1988-01-01", sex: "male", ancestry: "unknown" };
  const calls: string[] = [];
  edge.create.mockImplementation(async ({ tools }: ToolRequest) => {
    const { name } = tools[0];
    calls.push(name);
    const inputs: Record<string, object> = {
      record_extraction: {
        collectedAt: "2025-02-10",
        panels: [
          {
            name: null,
            rows: [
              ["TSH", 10.23, "µIU/mL", null, 1],
              ["HbA1c", 9, "%", null, 1],
            ],
          },
        ],
      },
      map_markers: { mappings: [{ index: 0, markerKey: "tsh" }] },
      write_narrative: { sentences: [] },
      write_findings: {
        findings: [
          { number: 1, body: "TSH rose from 5.41.", citedKeys: ["tsh"] },
          { number: 2, body: "Ask about HbA1c.", citedKeys: ["hba1c"] },
        ],
      },
    };
    return {
      content: [{ type: "tool_use", name, input: inputs[name] }],
      usage: { input_tokens: 7, output_tokens: 5 },
    };
  });
  files.earlier.mockResolvedValueOnce([
    {
      reportId: "gone",
      date: "2024-03-10",
      labName: null,
      markers: [{ markerKey: "tsh", value: 5.41, unit: "µIU/mL", status: "watch" }],
      studies: [],
    },
  ]);
  files.later.mockResolvedValueOnce([{ id: "later" }]);
  const visit = { date: "2025-02-11", labName: null, markers: [], studies: [] };
  files.visits.mockResolvedValueOnce(new Map([["later", { visit }]]));
  if (step === "replay") {
    await expectFailedSave(() => studyJob("history"));
    expect(pendingSave("report", "history", "r").value).toBeDefined();
    files.saveResult.mockClear();
  }
  let callsAtFirstSave = 0;
  files.saveResult.mockImplementationOnce(async () => {
    callsAtFirstSave = calls.length;
    return "stale";
  });
  await expect(studyJob("history", reportUsage(), step === "replay" ? 2 : 1)).resolves.toBe(true);
  const [before, after] = files.saveResult.mock.calls;
  expect(before![11]).toEqual(["gone", "later"]);
  expect(before![1].doctorQuestions.join(" ")).toContain("5.41");
  expect(after![11]).toEqual([]);
  expect(after![1].doctorQuestions.join(" ")).not.toContain("5.41");
  expect(after![6]).toContainEqual(
    expect.objectContaining({ kind: "risk", citedKeys: ["hba1c"], body: "Ask about HbA1c." }),
  );
  expect(after![6]).toContainEqual(expect.objectContaining({ kind: "risk", citedKeys: ["tsh"] }));
  expect(calls).toContain("write_findings");
  expect(calls).toHaveLength(callsAtFirstSave);
  expect(JSON.stringify(after![6])).not.toContain("5.41");
  expect(calls.filter((name) => name === "record_extraction")).toHaveLength(1);
});

test("deleting a sibling drops the pending save and keeps the paid study reads", async () => {
  onTestFinished(() => purgePendingSaves("owner"));
  await photos([1]);
  stubStudies(async (photo) => studyResult(photo));
  await expectFailedSave(() => studyJob("other-report"));
  expect(pendingSave("report", "other-report", "r").value).toBeDefined();
  expect(pendingSave("studies", "other-report", "r").value).toBeDefined();
  await deleteReport("owner", "other");
  expect(pendingSave("report", "other-report", "r").value).toBeUndefined();
  expect(pendingSave("studies", "other-report", "r").value).toBeDefined();
});

test("draft cleanup keeps the paid result of another report", async () => {
  await photos([1]);
  const reads = stubStudies(async (photo) => studyResult(photo));
  const usage = reportUsage();
  await expectFailedSave(() => studyJob("draft-cleanup", usage));
  await deleteReportById("owner", "draft");
  await expect(studyJob("draft-cleanup", usage, 2)).resolves.toBe(true);
  expect(reads.scan).toHaveLength(1);
  expect(files.downloads).toBe(1);
});

test.each([
  { source: "job", status: "queued", message: trimFailureMessage },
  { source: "operator", status: "done", message: readFailureMessage },
] as const)(
  "a failed $source queue insert blocks extraction after restart",
  async ({ source, status, message }) => {
    await photos([1]);
    files.status = status;
    const file = files.rows[0]!;
    file.storagePath = `failed-insert-${source}.jpg`;
    files.raw.set(file.storagePath, files.raw.get("path-0")!);
    file.pageClasses = source === "job" ? null : ["lab_panel"];
    files.markOriginal.mockRejectedValueOnce(new Error("Queue unavailable"));
    stubClassification(() => "identity_document");
    const attempt = jobClaim.run(
      async () => files.markOriginal.mock.calls.length === 0,
      () => processReport("r", reportUsage(), true, source),
    );
    const [first] = await Promise.allSettled([attempt]);
    const stored = { ...file };
    expect(files.markOriginal).toHaveBeenCalledExactlyOnceWith(file.storagePath);
    expect(files.originals.size).toBe(0);

    vi.resetModules();
    const restarted = await import("./process-report.service.js");
    edge.create.mockClear();
    const { extracted } = stubClassification();
    const [retry] = await Promise.allSettled([
      restarted.processReport("r", reportUsage(), true, source),
    ]);
    expect(extracted).toEqual([]);
    expect(edge.create).not.toHaveBeenCalled();
    expect(first).toMatchObject({ status: "rejected", reason: expect.any(AppError) });
    expect(first).toMatchObject({ reason: { status: 422, message } });
    expect(stored).toMatchObject(droppedFile);
    expect(retry).toMatchObject({ status: "rejected", reason: { status: 422, message } });
    expect(files.saveResult).not.toHaveBeenCalled();
  },
);

test("a scan needs enough allowance for one call under both limits", async () => {
  await photos([1]);
  const usage = reportUsage();
  usage.studyScans.model = "claude-sonnet-5-5";
  const overlaps = stubStudies();
  files.spentCents = 199.9;
  await expect(studyJob("daily-scan", usage)).rejects.toStrictEqual(
    new ReadStoppedError("daily_limit"),
  );
  files.spentCents = 0;
  files.earlierCents = 390;
  await expect(studyJob("monthly-scan", usage)).rejects.toStrictEqual(
    new ReadStoppedError("month_limit"),
  );
  expect(overlaps.scan).toEqual([]);
  expect(usage.studyScans.outputTokens).toBe(0);
});

test("a batch that would reach the 30-day limit runs one study at a time", async () => {
  await photos([1, 2, 3, 4, 5]);
  files.earlierCents = 300;
  const usage = reportUsage();
  usage.studyScans.model = "claude-sonnet-5-5";
  const overlaps = stubStudies();
  await expect(studyJob("monthly", usage)).resolves.toBe(true);
  expect(overlaps.scan).toEqual([1, 1, 1, 1, 1]);
});

test("a page of dash placeholders keeps the same score as blank flags", async () => {
  const rows = [
    ["Fasting glucose", 90, "mg/dL", null, 1],
    ["HbA1c", 5, "%", null, 1],
  ];
  const blank = await readLabRows(rows);
  const dashed = await readLabRows(rows.map((row) => [...row, "-"]));
  expect(dashed.output.score).toEqual(blank.output.score);
  expect(dashed.output.markers).toEqual(blank.output.markers);
});

test("a flagged repeat withholds calculated globulin and the ratio that uses it", async () => {
  const read = await readLabRows([
    ["Total protein", 7, "g/dL", null, 1],
    ["Albumin", 4, "g/dL", null, 1],
    ["Total protein", 7, "g/dL", null, 1, "H"],
  ]);
  expect(read.derivedRows).toMatchObject([
    { markerKey: "globulin", status: null, calibratedLow: 2 },
    { markerKey: "albumin_globulin_ratio", status: null, calibratedLow: 1.1 },
  ]);
  expect(read.output.verdict).toContain("Markers that we could not check: 3.");
});

test("a high ANC flag without a range stores null and warns in the verdict", async () => {
  const read = await readLabRows([
    ["Ferritin", 65, "ng/mL", null, 1],
    ["Absolute neutrophil count", 6.8, "10^3/uL", null, 1, "H"],
  ]);
  expect(read.markerRows).toMatchObject([
    { status: "optimal" },
    { markerKey: "neutrophils_abs", value: 6.8, status: null, calibratedHigh: 7 },
  ]);
  expect(read.output.verdict).toBe(
    "1 of 1 markers sit in your calibrated ranges. Markers that we could not check: 1.",
  );
});

test.each([
  ["QTc", "qtc_interval", 410, "ms"],
  ["Ventricular rate", "heart_rate", 75, "bpm"],
] as const)("an ECG merge cannot restore optimal %s", async (name, key, value, unit) => {
  const input = studyResult(1);
  input.studies[0]!.kind = "ecg";
  input.studies[0]!.measurements = [[key, value, unit, null]];
  await labWithoutBirthDate(true, 42, input, [[name, value, unit, null, 1, "H"]]);
  await processReport("r", reportUsage());
  const [, , markers, , , studies] = files.saveResult.mock.calls[0]!;
  const [{ study, measurements }] = studies;
  expect(measurements).toMatchObject([{ key, status: null }]);
  const merged = engine.mergeEcg(markers, [{ ...study, measurements }], "2025-03-14");
  expect(merged.duplicates).toHaveLength(1);
  expect(merged.markers).toMatchObject([{ markerKey: key, status: null }]);
});

test("a risk repeat keeps its readable range when the first range is reversed", async () => {
  const read = await readLabRows(
    [
      ["Ferritin", 20, "ng/mL", "30 - 13", 1],
      ["Ferritin", 5, "ng/mL", "15 - 100", 1],
    ],
    [],
    undefined,
    null,
  );
  expect(read.output.markers[0]).toMatchObject({
    value: 5,
    status: "risk",
    labRange: { low: 15, high: 100 },
  });
  expect(read.markerRows).toMatchObject([
    { markerKey: "ferritin", value: 5, labRangeLow: 15, labRangeHigh: 100 },
  ]);
});

test("a single mapped result keeps the reversed bounds in the printed unit", async () => {
  const read = await readLabRows([["Creatinine", 88.4, "umol/L", "104 - 59", 1]]);
  expect(read.markerRows).toMatchObject([
    { markerKey: "creatinine", printedUnit: "umol/L", labRangeLow: 104, labRangeHigh: 59 },
  ]);
  expect(read.output.markers[0]?.labRange).toBeUndefined();
});

test("a negative screen keeps its status unless the lab flags the result or its repeat", async () => {
  const negative = ["HBsAg", "Negative", null, null, 1];
  const normal = await readLabRows([negative, negative]);
  expect(normal.markerRows).toMatchObject([{ markerKey: "hbsag", status: "optimal" }]);
  const flagged = await readLabRows([
    [...negative, null],
    [...negative, "H"],
  ]);
  expect(flagged.markerRows).toMatchObject([
    { markerKey: "hbsag", value: null, valueText: "Negative", status: null },
  ]);
});

test("a single print without a unit keeps its reversed bounds without a unit change", async () => {
  const read = await readLabRows([["Creatinine", 5, null, "104 - 59", 1]]);
  expect(read.markerRows).toMatchObject([
    {
      markerKey: "creatinine",
      value: 5,
      printedValue: 5,
      printedUnit: null,
      labRangeLow: 104,
      labRangeHigh: 59,
    },
  ]);
  const row = read.markerRows[0]!;
  expect(["", null]).toContain(row.unit);
  expect(engine.labRangeUnitChanged(row)).toBe(false);
});

test("a zero repeat supplies the unit but keeps the first reversed bounds", async () => {
  const read = await readLabRows([
    ["Creatinine", 0, null, "104 - 59", 1],
    ["Creatinine", 0, "umol/L", null, 1],
  ]);
  expect(read.markerRows).toMatchObject([
    {
      markerKey: "creatinine",
      value: 0,
      unit: "mg/dL",
      printedValue: 0,
      printedUnit: null,
      labRangeLow: 104,
      labRangeHigh: 59,
    },
  ]);
  expect(engine.labRangeUnitChanged(read.markerRows[0]!)).toBe(true);
});

test.each([
  ["14.3-16.9", "ms", "440-520", "bpm", "82.5-97.5", "121-143", null],
  ["12-14", "milliseconds", "350-450 (25 mm/s)", "beats/minute", "60-90", "100-120", "optimal"],
  ["13-14", "msec", "0.35-0.4 s", "beats per minute", "60-75", "100-110", "optimal"],
  ["10-12", "milliseconds", "440-520", "beats/minute", "80-100", "90-100", null],
] as const)(
  "studies and vitals respect printed ranges with liver range %s and QTc in %s",
  async (liver, ms, qtc, bpm, pulse, pressure, status) => {
    const input = studyResult(1);
    const scan = input.studies[0]!;
    scan.measurements = [["liver_length", 13, "cm", liver]];
    input.studies.push(
      { ...scan, kind: "ecg", measurements: [["qtc_interval", 400, ms, qtc]] },
      {
        ...scan,
        kind: "examination",
        measurements: [
          ["pulse", 75, bpm, pulse],
          ["systolic_bp", 110, "mmHg", pressure],
        ],
      },
    );
    await labWithoutBirthDate(true, 34, input);
    await processReport("r", reportUsage());
    const [, , markers, , , studies] = files.saveResult.mock.calls[0]!;
    expect(studies).toMatchObject([
      { measurements: [{ key: "liver_length", status }] },
      { measurements: [{ key: "qtc_interval", unit: "ms", status }] },
      { measurements: [] },
    ]);
    expect(markers).toContainEqual(
      expect.objectContaining({ markerKey: "pulse", unit: "bpm", status }),
    );
    expect(markers).toContainEqual(expect.objectContaining({ markerKey: "systolic_bp", status }));
  },
);

test("study and vital units keep their spelling without clean bounds", async () => {
  const input = studyResult(1);
  const scan = input.studies[0]!;
  scan.kind = "ecg";
  scan.measurements = [["qtc_interval", 400, "milliseconds", null]];
  input.studies.push({
    ...scan,
    kind: "examination",
    measurements: [["pulse", 75, "beats/minute", "60-90 or 70-100"]],
  });
  await labWithoutBirthDate(true, 34, input);
  await processReport("r", reportUsage());
  const [, , markers, , , studies] = files.saveResult.mock.calls[0]!;
  expect(studies[0]).toMatchObject({ measurements: [{ unit: "milliseconds", status: null }] });
  expect(markers).toContainEqual(
    expect.objectContaining({ markerKey: "pulse", unit: "beats/minute", status: null }),
  );
});

test("a converted scan keeps the converted range but still flags a doubtful reading", async () => {
  const input = studyResult(1);
  input.studies[0]!.measurements = [["liver_length", 130, "mm", "100-120"]];
  await labWithoutBirthDate(true, 34, input, [
    ["Neutrophils", 4.2, "10^3/uL", "2-7", 1],
    ["Ferritin", 65, "ng/mL", null, 1],
  ]);
  await processReport("r", reportUsage());
  const [, report, markers, , , studies] = files.saveResult.mock.calls[0]!;
  expect(studies).toMatchObject([
    { measurements: [{ value: 13, unit: "cm", printedRange: "10-12", status: null }] },
  ]);
  expect(markers[0]).toMatchObject({ value: 4.2, status: null });
  expect(report.verdict).toContain("Markers that we could not check: 2.");
  expect(report.verdict).not.toContain("Nothing needs to move first");
});

test.each([
  { unit: "cm", saved: "cm" },
  { unit: "CM", saved: "cm" },
  { unit: "other", saved: "other" },
  { unit: null, saved: "" },
])("the spleen range converts beside an unchanged $unit range", async ({ unit, saved }) => {
  const input = studyResult(1);
  input.studies[0]!.measurements = [
    ["liver_length", 13, unit, "10-15"],
    ["spleen_length", 100, "mm", "80-120"],
  ];
  await labWithoutBirthDate(true, 34, input);
  await processReport("r", reportUsage());
  expect(files.saveResult.mock.calls[0]![5]).toMatchObject([
    {
      measurements: [
        { value: 13, unit: saved, printedRange: "10-15" },
        { value: 10, unit: "cm", printedRange: "8-12" },
      ],
    },
  ]);
});

test("study ranges survive ECG unit aliases and convert even for a zero value", async () => {
  const input = studyResult(1);
  const scan = input.studies[0]!;
  scan.measurements = [["liver_length", 0, "mm", "100-150"]];
  input.studies.push({
    ...scan,
    kind: "ecg",
    measurements: [
      ["p_axis", 45, "deg", "10-60"],
      ["heart_rate", 75, "beats/min", "60-100"],
    ],
  });
  await labWithoutBirthDate(true, 34, input);
  await processReport("r", reportUsage());
  expect(files.saveResult.mock.calls[0]![5]).toMatchObject([
    { measurements: [{ value: 0, unit: "cm", printedRange: "10-15" }] },
    {
      measurements: [
        { value: 45, unit: "°", printedRange: "10-60" },
        { value: 75, unit: "bpm", printedRange: "60-100" },
      ],
    },
  ]);
});

test.each([
  { key: "spleen_length", size: "130 x 50", from: "mm", value: 13, unit: "cm", text: "13 x 5" },
  {
    key: "right_kidney_length",
    size: "13 x 5",
    from: "cm",
    value: 130,
    unit: "mm",
    text: "130 x 50",
  },
])("both dimensions of $key are saved in $unit", async ({ key, size, from, value, unit, text }) => {
  const input = studyResult(1);
  input.studies[0]!.measurements = [[key, size, from, null]];
  await labWithoutBirthDate(true, 34, input);
  await processReport("r", reportUsage());
  expect(files.saveResult.mock.calls[0]![5]).toMatchObject([
    { measurements: [{ key, value, unit, valueText: text }] },
  ]);
});

test.each([
  { value: 130, unit: "mm", range: "< 12 cm", expected: "< 12 cm" },
  { value: 13, unit: "cm", range: "up to 120 mm", expected: "up to 12 cm" },
  { value: 13, unit: "cm", range: "90mm \u2013 125.5mm", expected: "9cm \u2013 12.55cm" },
  { value: 13, unit: "cm", range: "90 mm to 12 cm", expected: "9 to 12 cm" },
  { value: 13, unit: "cm", range: "90-120", expected: null },
  { value: 13, unit: "cm", range: "below 120 mm for adults", expected: null },
])("a $unit scan saves $range in cm or omits it", async ({ value, unit, range, expected }) => {
  const input = studyResult(1);
  input.studies[0]!.measurements = [["spleen_length", value, unit, range]];
  await labWithoutBirthDate(true, 34, input);
  await processReport("r", reportUsage());
  expect(files.saveResult.mock.calls[0]![5]).toMatchObject([
    { measurements: [{ key: "spleen_length", value: 13, unit: "cm", printedRange: expected }] },
  ]);
});

test.each([
  ["spleen_length", 120.4, "mm", "up to 120 mm", 12.04, "cm", "up to 12 cm", null],
  ["qtc_interval", 450.4, "ms", "350 ms - 0.45 sec", 450.4, "ms", "350 - 450 ms", null],
  ["qtc_interval", 450.4, "milliseconds", "350-450", 450.4, "ms", "350-450", null],
  ["spleen_length", 120.4, "mm", "90 mm to 12 cm", 12.04, "cm", "9 to 12 cm", null],
  ["spleen_length", 39.6, "mm", "4-12 cm", 3.96, "cm", "4-12 cm", null],
  ["spleen_length", 13, "mm", "< 12", 1.3, "cm", "< 1.2", null],
  ["right_kidney_length", 12.04, "cm", "9-12 cm", 120.4, "mm", "90-120 mm", null],
  ["spleen_length", "89.6 x 50", "mm", "90-120 mm", 8.96, "cm", "9-12 cm", "9 x 5"],
  ["spleen_length", 119.6, "mm", "up to 120 mm", 12, "cm", "up to 12 cm", null],
  ["spleen_length", 123.4, "mm", "up to 120 mm", 12.3, "cm", "up to 12 cm", null],
] as const)(
  "%s keeps the precision of %s only when rounding would mask an out-of-range value",
  async (key, inputValue, from, range, value, unit, printedRange, valueText) => {
    const input = studyResult(1);
    input.studies[0]!.measurements = [[key, inputValue, from, range]];
    await labWithoutBirthDate(true, 34, input);
    await processReport("r", reportUsage());
    expect(files.saveResult.mock.calls[0]![5]).toMatchObject([
      { measurements: [{ key, value, unit, printedRange, valueText }] },
    ]);
  },
);

test("a differently named mapped repeat leaves the first file and range in place", async () => {
  const read = await readLabRows(
    [
      ["Hemoglobin", 14, "g/dL", "13 - 17", 1],
      ["Sample A", 1, null, null, 1],
      ["Weight", 70, "kg", null, 1],
      ["Sample B", 50, "g/L", "120 - 160", 2],
    ],
    [{ index: 3, markerKey: "hemoglobin" }],
    { pageFiles: ["first", "second"], vitals: [], hasStudies: false },
    null,
  );
  const saved = read.markerRows.filter((row) => row.markerKey === "hemoglobin");
  expect(saved).toMatchObject([
    {
      rawName: "Hemoglobin",
      reportFileId: "first",
      value: 14,
      unit: "g/dL",
      printedValue: 14,
      printedUnit: "g/dL",
      status: "optimal",
      labRangeLow: 13,
      labRangeHigh: 17,
      calibratedLow: 13,
      calibratedHigh: 17,
      note: "50 g/L",
    },
  ]);
  expect(read.suggestions).toEqual([]);
});

test("Hb leaves the first mapped print and its suggestion in place", async () => {
  const read = await readLabRows(
    [
      ["Sample A", 140, "g/L", "130 - 170", 1],
      ["Hb", 5, "g/dL", null, 1],
    ],
    [{ index: 0, markerKey: "hemoglobin" }],
    undefined,
    null,
  );
  expect(read.markerRows).toMatchObject([
    {
      rawName: "Sample A",
      value: 14,
      printedValue: 140,
      printedUnit: "g/L",
      labRangeLow: 13,
      labRangeHigh: 17,
      status: "optimal",
      note: "5 g/dL",
    },
  ]);
  expect(read.suggestions).toEqual([
    {
      reportMarkerId: read.markerRows[0]!.id,
      rawName: "Sample A",
      unit: "g/L",
      suggestedMarkerKey: "hemoglobin",
    },
  ]);
});

test("a matching urgent repeat owns the saved result, file and range", async () => {
  const read = await readLabRows(
    [
      ["Hemoglobin", 14, "g/dL", "13 - 17", 1],
      ["Hemoglobin", 50, "g/L", "120 - 160", 2],
    ],
    [],
    { pageFiles: ["first", "second"], vitals: [], hasStudies: false },
    null,
  );
  expect(read.markerRows).toMatchObject([
    {
      reportFileId: "second",
      value: 5,
      printedValue: 50,
      printedUnit: "g/L",
      labRangeLow: 12,
      labRangeHigh: 16,
      status: "risk",
      note: "14 g/dL",
    },
  ]);
});

test.each(["HBsAg", "Anti-HCV"])("a reactive %s repeat stays in the note", async (name) => {
  const read = await readLabRows([
    [name, "Non-reactive", null, null, 1],
    [name, "Reactive", null, null, 1],
  ]);
  expect(read.markerRows).toMatchObject([
    { rawName: name, valueText: "Non-reactive", status: "optimal", note: "Reactive" },
  ]);
  expect(read.output.verdict).toContain("Ask your doctor");
});

test("a flagged first print stays unchecked when followed by Hb", async () => {
  const read = await readLabRows([
    ["Hemoglobin", 14, "g/dL", "13 - 17", 1, "H"],
    ["Hb", 5, "g/dL", null, 1, null],
  ]);
  expect(read.flaggedKeys.has("hemoglobin")).toBe(true);
  expect(read.output.verdict).toContain("We could not check any marker on this report");
  expect(read.markerRows).toMatchObject([
    {
      markerKey: "hemoglobin",
      rawName: "Hemoglobin",
      value: 14,
      printedValue: 14,
      status: null,
      note: "5 g/dL",
    },
  ]);
  const saved = read.markerRows[0]!;
  const suggestions = engine.buildSuggestions([
    {
      reportId: saved.reportId,
      date: "2026-01-01",
      markers: [{ ...saved, markerKey: saved.markerKey! }],
    },
  ]);
  expect(suggestions.some(({ kind }) => kind === "doctor_now")).toBe(false);
});

test("a first zero keeps its print when normalization selects a convertible Hb", async () => {
  const read = await readLabRows([
    ["Hemoglobin", 0, "cups", null, 1],
    ["Hb", 5, "g/dL", null, 1],
  ]);
  expect(read.markerRows).toMatchObject([
    { rawName: "Hemoglobin", printedValue: 0, printedUnit: "cups", value: 5, note: "5 g/dL" },
  ]);
});

test("a promoted critical hemoglobin keeps its own printed value, unit and range", async () => {
  const read = await readLabRows(
    [
      ["Hb", 14, "g/dL", "17 - 13", 1],
      ["Hemoglobin", 5, "gm%", null, 1],
    ],
    [],
    undefined,
    null,
  );
  expect(read.markerRows).toMatchObject([
    {
      markerKey: "hemoglobin",
      rawName: "Hemoglobin",
      value: 5,
      unit: "gm%",
      printedValue: 5,
      printedUnit: "gm%",
      labRangeLow: null,
      labRangeHigh: null,
      status: "risk",
      note: "14 g/dL",
    },
  ]);
});

test.each(["gm%", "g/dL"])(
  "a blood hemoglobin in %s keeps its value, print, range and file after a fluid row",
  async (unit) => {
    edge.create.mockResolvedValueOnce({
      content: [
        {
          type: "tool_use",
          name: "record_extraction",
          input: {
            panels: [
              { name: "Pleural Fluid", rows: [["Hemoglobin", 1, "g/dL", "0 - 2", 1]] },
              { name: "CBC", rows: [["Hemoglobin", 8, unit, "13 - 17", 2]] },
            ],
          },
        },
      ],
      usage: { input_tokens: 10, output_tokens: 10 },
    });
    edge.create.mockResolvedValue({ content: [], usage: { input_tokens: 1, output_tokens: 1 } });
    const read = await readReport(
      "r",
      [{ text: "Pleural Fluid" }, { text: "CBC" }],
      { dateOfBirth: "1988-01-01", sex: "male", ancestry: "unknown" },
      reportUsage(),
      { vitals: [], hasStudies: false, pageFiles: ["fluid", "blood"] },
    );
    expect(read.markerRows).toMatchObject([
      {
        markerKey: "hemoglobin",
        reportFileId: "blood",
        value: 8,
        unit,
        printedValue: 8,
        printedUnit: unit,
        labRangeLow: 13,
        labRangeHigh: 17,
        status: "risk",
        note: "1 g/dL",
      },
    ]);
  },
);

test("a suggested fluid name cannot displace a later blood hemoglobin at risk", async () => {
  const read = await readLabRows(
    [
      ["Pleural Fluid Hemoglobin", 1, "gm%", null, 1],
      ["Hemoglobin", 8, "gm%", "13 - 17", 1],
    ],
    [{ index: 0, markerKey: "hemoglobin" }],
  );
  expect(read.markerRows).toMatchObject([
    { markerKey: null, value: 1, status: null },
    { markerKey: "hemoglobin", value: 8, status: "risk" },
  ]);
});

test.each([0, 1])("a suggested gm%% row at index %i cannot hide a blood risk", async (index) => {
  const rows = [["Hemoglobin", 8, "gm%", "13 - 17", 1]];
  rows.splice(index, 0, ["Hb estimation", 14, "gm%", "13 - 17", 1]);
  const read = await readLabRows(rows, [{ index, markerKey: "hemoglobin" }]);
  expect(read.markerRows[index]).toMatchObject({ markerKey: null, value: 14, status: null });
  expect(read.markerRows[1 - index]).toMatchObject({
    markerKey: "hemoglobin",
    value: 8,
    status: "risk",
  });
});
