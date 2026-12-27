import { format } from "node:util";
import { beforeEach, expect, onTestFinished, test, vi } from "vitest";
import { reportUsage, stepUsage, usageDifference } from "../extraction/index.js";
import { insertLostUsage, listUserJobsLastDay } from "./spend.repo.js";
import {
  atClaudeFailureLimit,
  isAtDailyCostLimit,
  recordUsage,
  runPaidCall,
  trackClaudeFailures,
  userCostCentsLastDay,
} from "./spend.service.js";

vi.mock("./spend.repo.js", () => ({ insertLostUsage: vi.fn(), listUserJobsLastDay: vi.fn() }));

beforeEach(() => {
  vi.mocked(insertLostUsage).mockReset();
  vi.mocked(listUserJobsLastDay).mockReset();
});

test("a long Haiku call reaches the daily cap after 194 cents of earlier spend", async () => {
  vi.mocked(listUserJobsLastDay).mockResolvedValue([
    { usage: null, inputTokens: 970_000, outputTokens: 0 },
  ]);
  const usage = reportUsage();
  usage.extract = { ...stepUsage("claude-haiku-5-5"), inputTokens: 120_000 };
  await expect(isAtDailyCostLimit("owner", usage)).resolves.toBe(false);

  Object.assign(usage.extract, { longInputTokens: 120_000 });
  await expect(isAtDailyCostLimit("owner", usage)).resolves.toBe(true);
});

test.each([
  { inputTokens: 0, limited: false },
  { inputTokens: 1_000_000, limited: true },
])(
  "a retried daily cost read returns $limited for $inputTokens input tokens",
  async ({ inputTokens, limited }) => {
    vi.useFakeTimers();
    onTestFinished(() => {
      vi.useRealTimers();
    });
    vi.mocked(listUserJobsLastDay)
      .mockRejectedValueOnce(new Error("Offline"))
      .mockResolvedValueOnce([{ usage: null, inputTokens, outputTokens: 0 }]);

    const result = isAtDailyCostLimit("owner", reportUsage(), "job");
    await vi.advanceTimersByTimeAsync(999);
    expect(listUserJobsLastDay).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(vi.mocked(listUserJobsLastDay).mock.calls).toEqual([
      ["owner", "job"],
      ["owner", "job"],
    ]);
    await expect(result).resolves.toBe(limited);
  },
);

test("the second daily cost read error propagates without a third read", async () => {
  vi.useFakeTimers();
  onTestFinished(() => {
    vi.useRealTimers();
  });
  const error = new Error("Still offline");
  vi.mocked(listUserJobsLastDay)
    .mockRejectedValueOnce(new Error("Offline"))
    .mockRejectedValueOnce(error)
    .mockResolvedValueOnce([{ usage: null, inputTokens: 1_000_000, outputTokens: 0 }])
    .mockResolvedValue([]);

  const failed = expect(isAtDailyCostLimit("owner", reportUsage())).rejects.toBe(error);
  await vi.runAllTimersAsync();
  await failed;
  expect(await isAtDailyCostLimit("owner", reportUsage())).toBe(true);
});

test("only thrown Claude steps count and each failure expires after one hour", async () => {
  const hour = 3_600_000;
  const start = Date.now() - 2 * hour;
  const clock = vi.spyOn(Date, "now").mockReturnValue(start);
  onTestFinished(() => clock.mockRestore());
  const failure = new Error("Offline");
  const fail = () => trackClaudeFailures("reader", Promise.reject(failure));
  await expect(fail()).rejects.toBe(failure);
  clock.mockReturnValue(start + 1);
  for (let i = 0; i < 3; i++) await expect(fail()).rejects.toBe(failure);
  await trackClaudeFailures("reader", Promise.resolve(null));
  expect(atClaudeFailureLimit("reader")).toBe(false);
  await expect(fail()).rejects.toBe(failure);
  clock.mockReturnValue(start + hour - 1);
  expect(atClaudeFailureLimit("reader")).toBe(true);
  clock.mockReturnValue(start + hour);
  expect(atClaudeFailureLimit("reader")).toBe(false);
  await expect(fail()).rejects.toBe(failure);
  expect(atClaudeFailureLimit("reader")).toBe(true);
});

function usageLedger(loseFirstReceipt = false) {
  type Job = Parameters<typeof insertLostUsage>[1] & {
    userId: string | null;
    translationOf: string | undefined;
  };
  const jobs = new Map<string, Job>();
  let writes = 0;
  vi.mocked(insertLostUsage).mockImplementation(async (userId, tokens, translationOf) => {
    writes++;
    if (!jobs.has(tokens.id)) {
      jobs.set(tokens.id, structuredClone({ userId, ...tokens, translationOf }));
    }
    if (loseFirstReceipt && writes === 1) throw new Error("Connection lost after commit");
  });
  vi.mocked(listUserJobsLastDay).mockImplementation(async (userId, exclude) =>
    [...jobs.values()].filter((job) => job.userId === userId && job.id !== exclude),
  );
  return () => ({ writes, jobs: structuredClone([...jobs.values()]) });
}

test("a translation with only an unrecorded call writes a usage row with zero tokens", async () => {
  const ledger = usageLedger();
  const usage = reportUsage();
  usage.translate = {
    ...stepUsage("claude-haiku-5-5"),
    unrecordedCalls: 1,
    unrecordedInputTokens: 900,
    unrecordedOutputTokens: 16_000,
  };

  await recordUsage("owner", usage, "report");

  expect(ledger()).toStrictEqual({
    writes: 1,
    jobs: [
      {
        id: expect.any(String),
        userId: "owner",
        usage,
        inputTokens: 0,
        outputTokens: 0,
        translationOf: "report",
      },
    ],
  });
  await expect(userCostCentsLastDay("owner")).resolves.toBeCloseTo(0.809, 6);
  await expect(userCostCentsLastDay("other")).resolves.toBe(0);
});

test("a stale attempt saves only its own unrecorded calls even without tokens", async () => {
  const ledger = usageLedger();
  const before = reportUsage();
  before.extract.unrecordedCalls = 1;
  await recordUsage("owner", before);
  const usage = structuredClone(before);
  usage.extract.unrecordedCalls = 3;

  await recordUsage("owner", usageDifference(usage, before));

  const expected = reportUsage();
  expected.extract.unrecordedCalls = 2;
  const job = {
    id: expect.any(String),
    userId: "owner",
    inputTokens: 0,
    outputTokens: 0,
    translationOf: undefined,
  };
  expect(ledger()).toStrictEqual({
    writes: 2,
    jobs: [
      { ...job, usage: before },
      { ...job, usage: expected },
    ],
  });
});

test("a failed usage write retries with the same id after one second without logging", async () => {
  vi.useFakeTimers();
  const error = vi.spyOn(console, "error").mockImplementation(() => {});
  onTestFinished(() => {
    error.mockRestore();
    vi.useRealTimers();
  });
  const ledger = usageLedger(true);
  const usage = reportUsage();
  usage.narrative.outputTokens = 90;

  const result = recordUsage("owner", usage, { draft: true });
  await vi.advanceTimersByTimeAsync(999);
  const first = ledger();
  expect(first).toStrictEqual({
    writes: 1,
    jobs: [
      {
        id: expect.any(String),
        userId: "owner",
        usage,
        inputTokens: 0,
        outputTokens: 90,
        draft: true,
        translationOf: undefined,
      },
    ],
  });
  const cost = await userCostCentsLastDay("owner");
  expect(cost).toBeGreaterThan(0);
  await vi.advanceTimersByTimeAsync(1);
  expect(ledger()).toStrictEqual({ writes: 2, jobs: first.jobs });
  await expect(result).resolves.toBeUndefined();
  await expect(userCostCentsLastDay("owner")).resolves.toBe(cost);
  expect(error).not.toHaveBeenCalled();
});

test("separate usage writes get different ids even when the usage is identical", async () => {
  const ledger = usageLedger();
  const usage = reportUsage();
  usage.narrative.outputTokens = 90;
  await recordUsage("owner", usage);
  const cost = await userCostCentsLastDay("owner");
  expect(cost).toBeGreaterThan(0);
  await recordUsage("owner", usage);

  const { jobs, writes } = ledger();
  expect(writes).toBe(2);
  expect(jobs.map(({ id }) => id)).toEqual([expect.any(String), expect.any(String)]);
  expect(jobs[0]!.id).not.toBe(jobs[1]!.id);
  await expect(userCostCentsLastDay("owner")).resolves.toBe(2 * cost);
  for (const job of jobs) {
    await expect(userCostCentsLastDay("owner", job.id)).resolves.toBe(cost);
  }
});

test("two failed usage writes log unrecorded calls across all steps once and resolve", async () => {
  vi.useFakeTimers();
  const lines: string[] = [];
  const error = vi.spyOn(console, "error").mockImplementation((...args) => {
    lines.push(format(...args));
  });
  onTestFinished(() => {
    error.mockRestore();
    vi.useRealTimers();
  });
  let writes = 0;
  vi.mocked(insertLostUsage).mockImplementation(async () => {
    writes++;
    if (writes === 1) throw new Error("Offline");
    throw Object.assign(new Error("Still offline\nparams: private-marker"), {
      params: ["private-marker"],
    });
  });
  const usage = reportUsage();
  usage.classify.unrecordedCalls = 1;
  usage.extract.unrecordedCalls = 2;

  const result = recordUsage("owner", usage);
  await vi.runAllTimersAsync();
  await expect(result).resolves.toBeUndefined();

  expect(writes).toBe(2);
  expect(lines).toEqual([
    "spend step=lost_usage input_tokens=0 output_tokens=0 unrecorded_calls=3 error=Still offline",
  ]);
  expect(lines.join("\n")).not.toContain("private-marker");
});

test("a queued call runs after the previous call fails", async () => {
  let fail!: (error: Error) => void;
  const gate = new Promise<void>((_, reject) => {
    fail = reject;
  });
  const first = runPaidCall("alice", () => gate);
  const next = vi.fn(async () => "done");
  const second = runPaidCall("alice", next);

  await Promise.resolve();
  expect(next).not.toHaveBeenCalled();
  fail(new Error("Save failed"));
  await expect(first).rejects.toThrow("Save failed");
  await expect(second).resolves.toBe("done");
});

test("another account can finish a paid call while the first account waits", async () => {
  let finish!: () => void;
  const gate = new Promise<void>((resolve) => {
    finish = resolve;
  });
  const first = runPaidCall("alice", () => gate);
  const second = runPaidCall("bob", async () => "done");

  await expect(second).resolves.toBe("done");
  finish();
  await first;
});

function holdAccount() {
  vi.useFakeTimers();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const first = runPaidCall("alice", () => gate);
  onTestFinished(async () => {
    vi.useRealTimers();
    release();
    await first;
  });
  return release;
}

test("after ten seconds the caller gets the fallback and its skipped turn never runs", async () => {
  const release = holdAccount();
  const skipped = vi.fn(async () => "paid");
  const received = vi.fn();
  const result = runPaidCall("alice", skipped, () => "engine").then(received);

  await vi.advanceTimersByTimeAsync(9_999);
  expect(received).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  expect(received).toHaveBeenCalledExactlyOnceWith("engine");

  const later = vi.fn(async () => "later");
  const next = runPaidCall("alice", later);
  await vi.advanceTimersByTimeAsync(10_001);
  expect(later).not.toHaveBeenCalled();
  release();
  await Promise.all([result, next]);
  expect(later).toHaveBeenCalledTimes(1);
  expect(skipped).not.toHaveBeenCalled();
});

test("a turn that starts in time can run longer than ten seconds", async () => {
  const release = holdAccount();
  const fallback = vi.fn(() => "engine");
  const result = runPaidCall(
    "alice",
    () => new Promise<string>((resolve) => setTimeout(() => resolve("paid"), 11_000)),
    fallback,
  );

  await vi.advanceTimersByTimeAsync(9_999);
  release();
  await vi.advanceTimersByTimeAsync(11_001);
  await expect(result).resolves.toBe("paid");
  expect(fallback).not.toHaveBeenCalled();
});

test("a turn that starts in time passes its error to the caller", async () => {
  const release = holdAccount();
  const result = runPaidCall(
    "alice",
    async () => {
      throw new Error("Call failed");
    },
    () => "engine",
  );
  release();
  await expect(result).rejects.toThrow("Call failed");
});
