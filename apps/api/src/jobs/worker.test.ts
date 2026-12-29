import { AsyncLocalStorage } from "node:async_hooks";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { jobQueued } from "../lib/job-wake.js";
import { remove } from "../lib/storage.js";
import { startWorker } from "./worker.js";

const { claimJob, updateJob } = vi.hoisted(() => ({ claimJob: vi.fn(), updateJob: vi.fn() }));

vi.mock("./jobs.repo.js", () => ({ claimJob, updateJob }));
vi.mock("./budget.js", () => ({ resumeIfUnderBudget: vi.fn() }));
vi.mock("./process-report.job.js", () => ({
  handleProcessReport: vi.fn(),
  failProcessReport: vi.fn(),
  finishedProcessReport: async () => true,
}));
vi.mock("../modules/admin/index.js", () => ({ logAlerts: vi.fn() }));
vi.mock("../modules/reports/index.js", () => ({ failReport: vi.fn() }));
vi.mock("../modules/retention/retention.repo.js", () => ({
  listExpiredReports: async () => [],
  listUncheckedReports: async () => [],
  dropExpiredOriginals: vi.fn(),
  deleteExpiredStoppedUploads: vi.fn(),
  deleteFinishedJobs: vi.fn(),
  blankJobErrors: vi.fn(),
  deleteClearedQuestions: vi.fn(),
  deleteDeletionLogRows: vi.fn(),
  deleteOldDrafts: vi.fn(),
  deleteEmptyFailures: vi.fn(),
}));
vi.mock("../modules/storage-deletions/storage-deletions.repo.js", () => ({
  listRemovablePaths: async (after?: string) => (after ? [] : ["owner/id/original.pdf"]),
  finishDeletions: vi.fn(),
}));
vi.mock("../lib/storage.js", () => ({ remove: vi.fn() }));
vi.mock("../modules/extraction/index.js", () => ({}));
vi.mock("../modules/spend/spend.repo.js", () => ({}));
vi.mock("../middleware/logger.js", () => ({
  errorMessage: String,
  log: { info: vi.fn(), error: vi.fn() },
}));

let worker: ReturnType<typeof startWorker>;

beforeEach(() => {
  vi.useFakeTimers();
  claimJob.mockReset();
  updateJob.mockReset();
});

afterEach(async () => {
  await worker.stop();
  vi.useRealTimers();
});

test("a fresh worker retries a queued deletion once on its first tick", async () => {
  vi.resetModules();
  vi.mocked(remove).mockClear();
  worker = (await import("./worker.js")).startWorker();
  await vi.advanceTimersByTimeAsync(0);
  expect(remove).toHaveBeenCalledExactlyOnceWith(["owner/id/original.pdf"]);
});

test("an idle wake claims a job immediately and replaces the old poll", async () => {
  worker = startWorker();
  await vi.advanceTimersByTimeAsync(1_000);
  const job = { id: "job", kind: "process_report", payload: { reportId: "report" } };
  claimJob.mockResolvedValueOnce(job);
  jobQueued.emit("queued");
  await vi.advanceTimersByTimeAsync(0);
  expect(updateJob).toHaveBeenCalledWith(job, { status: "done", error: null }, false);
  await vi.advanceTimersByTimeAsync(4_999);
  expect(claimJob).toHaveBeenCalledTimes(3);
  await vi.advanceTimersByTimeAsync(1);
  expect(claimJob).toHaveBeenCalledTimes(4);
});

test("one wake drains two jobs and polling resumes after the empty claim", async () => {
  worker = startWorker();
  await vi.advanceTimersByTimeAsync(0);
  claimJob.mockClear();
  claimJob
    .mockResolvedValueOnce({ id: "first", kind: "process_report" })
    .mockResolvedValueOnce({ id: "second", kind: "process_report" });
  jobQueued.emit("queued");
  await vi.advanceTimersByTimeAsync(1);
  expect(updateJob).toHaveBeenCalledTimes(2);
  expect(claimJob).toHaveBeenCalledTimes(3);
  await vi.advanceTimersByTimeAsync(4_998);
  expect(claimJob).toHaveBeenCalledTimes(3);
  await vi.advanceTimersByTimeAsync(2);
  expect(claimJob).toHaveBeenCalledTimes(4);
});

test("a failed claim waits five seconds before polling again", async () => {
  claimJob.mockRejectedValueOnce(new Error("Claim failed"));
  worker = startWorker();
  await vi.advanceTimersByTimeAsync(4_999);
  expect(claimJob).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(1);
  expect(claimJob).toHaveBeenCalledTimes(2);
});

test("wakes during a claim schedule one immediate tick and then resume polling", async () => {
  let release!: () => void;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  claimJob.mockReturnValueOnce(held);
  worker = startWorker();
  await vi.advanceTimersByTimeAsync(0);
  jobQueued.emit("queued");
  jobQueued.emit("queued");
  await vi.advanceTimersByTimeAsync(0);
  expect(claimJob).toHaveBeenCalledTimes(1);
  release();
  await vi.advanceTimersByTimeAsync(0);
  expect(claimJob).toHaveBeenCalledTimes(2);
  await vi.advanceTimersByTimeAsync(4_999);
  expect(claimJob).toHaveBeenCalledTimes(2);
  await vi.advanceTimersByTimeAsync(1);
  expect(claimJob).toHaveBeenCalledTimes(3);
});

test("stopping removes the wake listener and cancels polling", async () => {
  worker = startWorker();
  await vi.advanceTimersByTimeAsync(0);
  jobQueued.emit("queued");
  await vi.advanceTimersByTimeAsync(0);
  await worker.stop();
  jobQueued.emit("queued");
  await vi.advanceTimersByTimeAsync(5_000);
  expect(claimJob).toHaveBeenCalledTimes(2);
  expect(jobQueued.listenerCount("queued")).toBe(0);
});

test("a wake keeps the request context out of the worker", async () => {
  worker = startWorker();
  const request = new AsyncLocalStorage<string>();
  await vi.advanceTimersByTimeAsync(0);
  const stores: (string | undefined)[] = [];
  claimJob.mockImplementation(() => {
    stores.push(request.getStore());
  });
  request.run("request-id", () => jobQueued.emit("queued"));
  await vi.advanceTimersByTimeAsync(0);
  expect(stores).toEqual([undefined]);
});

test("the hard stop lets a fourth attempt fail and refund the report without parking it", async ({
  onTestFinished,
}) => {
  vi.resetModules();
  vi.doUnmock("./budget.js");
  vi.doUnmock("./process-report.job.js");
  vi.doUnmock("../modules/reports/index.js");
  vi.doUnmock("../modules/extraction/index.js");
  const parkJob = vi.fn(async () => true);
  const updateReportStatus = vi.fn().mockResolvedValue("updated");
  const create = vi.fn();
  vi.doMock("../modules/spend/spend.repo.js", () => ({
    listUserJobsLast30Days: async () => [],
    listUserQuestionsLast30Days: async () => [],
    hasParkedJobs: async () => false,
    parkJob,
  }));
  vi.doMock("../modules/reports/reports.repo.js", () => ({
    findReportStatus: async () => "processing",
    updateReportStatus,
  }));
  vi.doMock("../lib/anthropic.js", async (importOriginal) => ({
    ...(await importOriginal<typeof import("../lib/anthropic.js")>()),
    anthropic: { messages: { create } },
  }));
  const { env } = await import("../config/env.js");
  const previous = env.CLAUDE_HARD_STOP;
  onTestFinished(() => {
    env.CLAUDE_HARD_STOP = previous;
    vi.doUnmock("../lib/anthropic.js");
    vi.doUnmock("../modules/reports/reports.repo.js");
    vi.doUnmock("../modules/spend/spend.repo.js");
    vi.resetModules();
  });
  env.CLAUDE_HARD_STOP = true;
  const reportId = "0b8f7a52-2a4e-4f3c-9d5e-6f1a2b3c4d5e";
  const job = { id: "job", attempts: 4, kind: "process_report", payload: { reportId } };
  claimJob.mockResolvedValueOnce(job);
  updateJob.mockResolvedValueOnce(true);

  worker = (await import("./worker.js")).startWorker();
  await vi.advanceTimersByTimeAsync(0);

  expect(parkJob).not.toHaveBeenCalled();
  expect(updateJob).toHaveBeenCalledWith(job, expect.objectContaining({ status: "failed" }), false);
  expect(updateReportStatus).toHaveBeenCalledWith(
    reportId,
    "failed",
    expect.any(String),
    expect.any(Function),
    [reportId],
    undefined,
    job,
    undefined,
    expect.any(Object),
  );
  expect(create).not.toHaveBeenCalled();
});
