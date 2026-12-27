import { beforeEach, expect, onTestFinished, test, vi } from "vitest";
import { env } from "../config/env.js";
import { parkIfOverBudget, resumeIfUnderBudget } from "./budget.js";

const edge = vi.hoisted(() => ({
  tokens: { inputTokens: 0, outputTokens: 0, reads: 0 },
  jobs: new Map<string, string>(),
  listQuestionsThisMonth: vi.fn(async () => []),
  listJobsThisMonth: vi.fn(),
  parkReply: vi.fn(async () => true),
  attempts: 1,
  report: "queued",
  updateReportStatus: vi.fn(),
  warnings: [] as string[],
}));

vi.mock("../modules/spend/spend.repo.js", () => ({
  listUserJobsLast30Days: async () => [],
  listUserQuestionsLast30Days: async () => [],
  listQuestionsThisMonth: edge.listQuestionsThisMonth,
  listJobsThisMonth: edge.listJobsThisMonth,
  hasParkedJobs: async () => [...edge.jobs.values()].includes("paused_budget"),
  parkJob: async ({ id, attempts }: { id: string; attempts: number }) => {
    if (edge.jobs.get(id) !== "running" || edge.attempts !== attempts) return false;
    edge.attempts = Math.max(0, attempts - 1);
    edge.jobs.set(id, "paused_budget");
    return edge.parkReply();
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
  vi.clearAllMocks();
  edge.listJobsThisMonth.mockImplementation(async () => [
    { userId: null, status: "done", usage: null, ...edge.tokens },
  ]);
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

test("the hard stop parks a read below the cap until the owner disables the stop", async () => {
  const previous = env.CLAUDE_HARD_STOP;
  const previousCap = env.CLAUDE_MONTHLY_CAP_CENTS;
  onTestFinished(() => {
    env.CLAUDE_HARD_STOP = previous;
    env.CLAUDE_MONTHLY_CAP_CENTS = previousCap;
  });
  env.CLAUDE_MONTHLY_CAP_CENTS = 2000;
  env.CLAUDE_HARD_STOP = true;
  const warnings = edge.warnings.length;

  expect(await parkIfOverBudget(job)).toBe(true);
  expect(edge.jobs.get(job.id)).toBe("paused_budget");
  expect(edge.report).toBe("paused");
  await resumeIfUnderBudget();
  expect(edge.jobs.get(job.id)).toBe("paused_budget");
  expect(edge.warnings).toHaveLength(warnings);

  env.CLAUDE_HARD_STOP = false;
  await resumeIfUnderBudget();
  expect(edge.jobs.get(job.id)).toBe("queued");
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

test("a later poll resumes a job parked by another worker", async () => {
  env.CLAUDE_MONTHLY_CAP_CENTS = 2000;
  edge.jobs.set("earlier", "paused_budget");
  await resumeIfUnderBudget();
  expect(edge.jobs.get("earlier")).toBe("queued");

  edge.jobs.set(job.id, "paused_budget");
  await resumeIfUnderBudget();
  expect(edge.jobs.get(job.id)).toBe("queued");
});

test("a job resumes after the database parks it but the reply is lost", async () => {
  env.CLAUDE_MONTHLY_CAP_CENTS = 1;
  edge.tokens.inputTokens = 0;
  edge.jobs.set("earlier", "paused_budget");
  await resumeIfUnderBudget();
  expect(edge.jobs.get("earlier")).toBe("queued");

  edge.tokens.inputTokens = 10_000;
  edge.parkReply.mockRejectedValueOnce(new Error("Connection lost"));
  await expect(parkIfOverBudget(job)).rejects.toThrow("Connection lost");
  expect(edge.jobs.get(job.id)).toBe("paused_budget");

  edge.tokens.inputTokens = 0;
  await resumeIfUnderBudget();
  expect(edge.jobs.get(job.id)).toBe("queued");
});

test("a poll with no parked jobs skips both monthly spend reads", async () => {
  await resumeIfUnderBudget();

  expect(edge.listJobsThisMonth).not.toHaveBeenCalled();
  expect(edge.listQuestionsThisMonth).not.toHaveBeenCalled();
});

test("a job parked by another worker stays paused above the cap", async () => {
  env.CLAUDE_MONTHLY_CAP_CENTS = 1;
  edge.jobs.set(job.id, "paused_budget");

  await resumeIfUnderBudget();

  expect(edge.jobs.get(job.id)).toBe("paused_budget");
});

test("a resumed job is parked again if spend exceeds the cap before it runs", async () => {
  env.CLAUDE_MONTHLY_CAP_CENTS = 1;
  edge.tokens.inputTokens = 0;
  edge.jobs.set(job.id, "paused_budget");
  await resumeIfUnderBudget();
  expect(edge.jobs.get(job.id)).toBe("queued");

  edge.jobs.set(job.id, "running");
  edge.tokens.inputTokens = 10_000;
  expect(await parkIfOverBudget(job)).toBe(true);
  expect(edge.jobs.get(job.id)).toBe("paused_budget");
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

test("payment checks run even when report spending reaches the cap", async () => {
  env.CLAUDE_MONTHLY_CAP_CENTS = 1;
  expect(await parkIfOverBudget({ ...job, kind: "reconcile_payment" })).toBe(false);
  expect(edge.jobs.get(job.id)).toBe("running");
  expect(edge.listJobsThisMonth).not.toHaveBeenCalled();
});
