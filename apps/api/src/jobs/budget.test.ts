import { beforeEach, expect, test, vi } from "vitest";
import { env } from "../config/env.js";
import { parkIfOverBudget, resumeIfUnderBudget } from "./budget.js";

const edge = vi.hoisted(() => ({
  tokens: { inputTokens: 0, outputTokens: 0, reads: 0 },
  jobs: new Map<string, string>(),
  attempts: 1,
  report: "queued",
  updateReportStatus: vi.fn(),
  warnings: [] as string[],
}));

vi.mock("../modules/spend/spend.repo.js", () => ({
  hasParkedJobs: async () => [...edge.jobs.values()].includes("paused_budget"),
  listQuestionsThisMonth: async () => [],
  listJobsThisMonth: async () => [{ userId: null, status: "done", usage: null, ...edge.tokens }],
  parkJob: async ({ id, attempts }: { id: string; attempts: number }) => {
    if (edge.jobs.get(id) !== "running" || edge.attempts !== attempts) return false;
    edge.attempts = Math.max(0, attempts - 1);
    edge.jobs.set(id, "paused_budget");
    return true;
  },
  resumeParkedJobs: async () => {
    const parked = [...edge.jobs].filter(([, status]) => status === "paused_budget");
    parked.forEach(([id]) => edge.jobs.set(id, "queued"));
    return parked.length;
  },
}));
vi.mock("../modules/reports/reports.repo.js", () => ({
  updateReportStatus: edge.updateReportStatus,
  findReportStatus: async () => edge.report,
}));
vi.mock("../middleware/logger.js", () => ({
  log: {
    info: () => undefined,
    warn: (...args: unknown[]) => edge.warnings.push(args.join(" ")),
    error: () => undefined,
  },
}));

const reportId = "0b8f7a52-2a4e-4f3c-9d5e-6f1a2b3c4d5e";
const job = { id: "job-1", attempts: 1, kind: "process_report", payload: { reportId } };

beforeEach(() => {
  edge.tokens = { inputTokens: 10_000, outputTokens: 0, reads: 1 };
  edge.jobs.clear();
  edge.jobs.set(job.id, "running");
  edge.attempts = job.attempts;
  edge.report = "queued";
  edge.updateReportStatus
    .mockReset()
    .mockImplementation(
      async (_id: string, status: string, _error: null, skip: (current: string) => boolean) => {
        if (skip(edge.report)) return "skipped";
        edge.report = status;
        return "updated";
      },
    );
});

test("over the cap the job is parked, its report shows paused, and one warning is logged per hour", async () => {
  env.CLAUDE_MONTHLY_CAP_CENTS = 1;

  expect(await parkIfOverBudget(job)).toBe(true);
  await resumeIfUnderBudget();

  expect(edge.jobs.get(job.id)).toBe("paused_budget");
  expect(edge.updateReportStatus).toHaveBeenCalledWith(
    reportId,
    "paused",
    null,
    expect.any(Function),
  );
  expect(edge.warnings).toHaveLength(1);
  expect(edge.warnings[0]).toContain("spent_cents=2.00 cap_cents=1");
});

test("raising the cap resumes parked jobs on the next poll and lets new jobs run", async () => {
  edge.jobs.set(job.id, "paused_budget");
  env.CLAUDE_MONTHLY_CAP_CENTS = 2000;

  await resumeIfUnderBudget();

  expect(edge.jobs.get(job.id)).toBe("queued");
  expect(await parkIfOverBudget(job)).toBe(false);
});

test("a parked job resumes when spend drops below the cap even if pausing the report failed", async () => {
  env.CLAUDE_MONTHLY_CAP_CENTS = 1;
  edge.tokens.inputTokens = 0;
  await resumeIfUnderBudget();

  edge.tokens.inputTokens = 10_000;
  edge.updateReportStatus.mockRejectedValueOnce(new Error("pause failed"));
  await expect(parkIfOverBudget(job)).rejects.toThrow("pause failed");
  expect(edge.jobs.get(job.id)).toBe("paused_budget");

  edge.tokens.inputTokens = 0;
  await resumeIfUnderBudget();
  expect(edge.jobs.get(job.id)).toBe("queued");
});

test("parking twice returns one attempt and pauses one report", async () => {
  env.CLAUDE_MONTHLY_CAP_CENTS = 1;
  const running = { ...job, attempts: 3 };
  edge.attempts = running.attempts;

  expect(await parkIfOverBudget(running)).toBe(true);
  expect(await parkIfOverBudget(running)).toBe(true);

  expect([...edge.jobs]).toEqual([[job.id, "paused_budget"]]);
  expect(edge.attempts).toBe(2);
  expect(edge.report).toBe("paused");
  expect(edge.updateReportStatus).toHaveBeenCalledTimes(1);
});

test("two polls release only parked jobs", async () => {
  env.CLAUDE_MONTHLY_CAP_CENTS = 1;
  await parkIfOverBudget(job);
  edge.jobs.set("other", "paused_budget");
  edge.jobs.set("active", "running");
  edge.jobs.set("finished", "done");
  expect(edge.jobs.get(job.id)).toBe("paused_budget");

  env.CLAUDE_MONTHLY_CAP_CENTS = 2000;
  await resumeIfUnderBudget();
  expect(edge.jobs.get(job.id)).toBe("queued");
  edge.jobs.set(job.id, "running");
  await resumeIfUnderBudget();

  expect([...edge.jobs]).toEqual([
    [job.id, "running"],
    ["other", "queued"],
    ["active", "running"],
    ["finished", "done"],
  ]);
  expect(edge.report).toBe("paused");
});
