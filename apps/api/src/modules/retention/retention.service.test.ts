import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { stoppedUploadMessage, uncheckedFilesMessage } from "../../common/problem-copy.js";

type ListUnchecked = (before: Date) => Promise<{ id: string; owner: string }[]>;
type Sweep = (before: Date) => Promise<number>;

const repo = vi.hoisted(() => ({
  listUncheckedReports: vi.fn<ListUnchecked>(async () => [{ id: "failed", owner: "owner" }]),
  dropUncheckedOriginals: vi.fn(async () => {
    pending.add("unchecked");
  }),
  listExpiredReports: vi.fn(async () => [{ id: "queued", owner: "owner", status: "queued" }]),
  dropExpiredOriginals: vi.fn(async () => {
    pending.add("untrimmed");
    pending.add("other-file");
  }),
  deleteOldDrafts: vi.fn<Sweep>(async () => {
    pending.add("draft");
    return 1;
  }),
  deleteEmptyFailures: vi.fn<Sweep>(async () => {
    pending.add("failed");
    return 1;
  }),
  deleteExpiredStoppedUploads: vi.fn(async () => 0),
  deleteFinishedJobs: vi.fn<Sweep>(async () => 2),
  blankJobErrors: vi.fn<Sweep>(async () => 1),
  deleteClearedQuestions: vi.fn<Sweep>(async () => 3),
  deleteDeletionLogRows: vi.fn<Sweep>(async () => 0),
}));

vi.mock("./retention.repo.js", () => repo);

const reports = vi.hoisted(() => ({
  updateReportStatus: vi.fn<(id: string) => Promise<string>>(async () => "dropped"),
}));
vi.mock("../reports/reports.repo.js", () => reports);

const { sweepIfDue } = await import("./retention.service.js");

const minute = 60 * 1000;

beforeEach(() => {
  vi.useFakeTimers();
  reports.updateReportStatus.mockClear();
  for (const fn of Object.values(repo)) fn.mockClear();
});

afterEach(() => vi.useRealTimers());

const cutoff = (fn: { mock: { calls: [Date][] } }) => fn.mock.calls.at(-1)?.[0].toISOString();

test("a sweep deletes jobs after 30 days, blanks job errors after 7 days, questions after 90 days and log rows after 2 years", async () => {
  vi.setSystemTime(new Date("2028-03-01T09:30:00.000Z"));

  await sweepIfDue();

  expect(cutoff(repo.deleteFinishedJobs)).toBe("2028-01-31T09:30:00.000Z");
  expect(cutoff(repo.blankJobErrors)).toBe("2028-02-23T09:30:00.000Z");
  expect(cutoff(repo.deleteClearedQuestions)).toBe("2027-12-02T09:30:00.000Z");
  expect(cutoff(repo.deleteDeletionLogRows)).toBe("2026-03-01T09:30:00.000Z");
});

test("the sweep runs once per hour, not on every worker poll", async () => {
  vi.setSystemTime(new Date("2028-06-01T00:00:00.000Z"));
  await sweepIfDue();
  vi.advanceTimersByTime(59 * minute);
  await sweepIfDue();
  expect(repo.deleteFinishedJobs).toHaveBeenCalledTimes(1);

  vi.advanceTimersByTime(minute);
  await sweepIfDue();
  expect(repo.deleteFinishedJobs).toHaveBeenCalledTimes(2);
});

test("a failed sweep waits one hour before the next try", async () => {
  vi.setSystemTime(new Date("2028-07-01T00:00:00.000Z"));
  repo.deleteFinishedJobs.mockRejectedValueOnce(new Error("connection lost"));

  await expect(sweepIfDue()).rejects.toThrow("connection lost");
  vi.advanceTimersByTime(30 * minute);
  await sweepIfDue();
  expect(repo.deleteFinishedJobs).toHaveBeenCalledTimes(1);

  vi.advanceTimersByTime(30 * minute);
  await sweepIfDue();
  expect(repo.deleteFinishedJobs).toHaveBeenCalledTimes(2);
  expect(repo.deleteDeletionLogRows).toHaveBeenCalledTimes(1);
});

const pending = vi.hoisted(() => new Set<string>());
vi.mock("../storage-deletions/storage-deletions.repo.js", () => ({
  listRemovablePaths: async (after?: string) => (after ? [] : [...pending]),
  finishDeletions: async () => {},
}));

vi.mock("../../lib/storage.js", () => ({
  remove: async (paths: string[]) => paths.forEach((p) => pending.delete(p)),
}));

test("the hourly sweep expires hour-old drafts and empty thirty-day failures then drains", async () => {
  vi.setSystemTime(new Date("2028-09-01T00:00:00Z"));
  pending.add("retry");
  await sweepIfDue();
  expect(cutoff(repo.deleteOldDrafts)).toBe("2028-08-31T23:00:00.000Z");
  expect(cutoff(repo.deleteEmptyFailures)).toBe("2028-08-02T00:00:00.000Z");
  expect(repo.dropExpiredOriginals).toHaveBeenCalledTimes(1);
  expect(pending.size).toBe(0);
});

test("a failed sweep drains pending files and propagates the original error", async () => {
  vi.setSystemTime(new Date("2028-10-01T00:00:00Z"));
  pending.add("retry");
  const error = new Error("connection lost");
  repo.deleteFinishedJobs.mockRejectedValueOnce(error);

  await expect(sweepIfDue()).rejects.toBe(error);
  expect(pending.size).toBe(0);
});

test("a failed paused report does not stop the sweep from handling other reports", async () => {
  vi.setSystemTime(new Date("2028-11-01T00:00:00Z"));
  repo.listExpiredReports.mockResolvedValueOnce([
    { id: "first", owner: "owner", status: "paused" },
    { id: "second", owner: "owner", status: "paused" },
    { id: "third", owner: "owner", status: "processing" },
  ]);
  reports.updateReportStatus.mockRejectedValueOnce(new Error("Write failed"));
  await sweepIfDue();
  expect(reports.updateReportStatus.mock.calls.map(([id]) => id)).toEqual(["first", "second"]);
  expect(repo.dropExpiredOriginals).toHaveBeenCalledWith("owner", "third");
  expect(pending.size).toBe(0);
});

test("the sweep drops unchecked files an hour after failure and drains the deletions", async () => {
  vi.setSystemTime(new Date("2028-12-01T12:00:00Z"));
  await sweepIfDue();
  expect(repo.deleteExpiredStoppedUploads).toHaveBeenCalledWith(
    stoppedUploadMessage,
    new Date("2028-12-01T11:00:00Z"),
  );
  expect(cutoff(repo.listUncheckedReports)).toBe("2028-12-01T11:00:00.000Z");
  expect(repo.dropUncheckedOriginals).toHaveBeenCalledWith(
    "owner",
    "failed",
    new Date("2028-12-01T11:00:00Z"),
    uncheckedFilesMessage,
  );
  expect(pending.size).toBe(0);
});
