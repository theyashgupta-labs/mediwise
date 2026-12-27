import { afterEach, beforeEach, expect, test, vi } from "vitest";
import type { FindingsUsage } from "../modules/findings/index.js";

const edge = vi.hoisted(() => ({
  query: vi.fn<(sql: string, params: unknown[]) => Promise<{ rows: string[][] }>>(),
  processReport: vi.fn(),
  isOverBudget: vi.fn(),
  userCostCentsLastDay: vi.fn(),
  recordUsage: vi.fn(),
  warn: vi.fn(),
  info: vi.fn(),
}));

vi.mock("./client.js", async () => {
  const { drizzle } = await import("drizzle-orm/pg-proxy");
  const db = drizzle(edge.query);
  return { db: Object.assign(db, { $client: { end: async () => {} } }) };
});
vi.mock("../middleware/logger.js", () => ({
  errorMessage: String,
  log: { warn: edge.warn, info: edge.info, error: vi.fn() },
}));
vi.mock("../modules/reports/index.js", () => ({ processReport: edge.processReport }));
vi.mock("../modules/extraction/index.js", () => ({ reportUsage: () => ({ findings: {} }) }));
vi.mock("../modules/spend/index.js", () => ({
  isOverBudget: edge.isOverBudget,
  userCostCentsLastDay: edge.userCostCentsLastDay,
  userDailyCostCapCents: 200,
  recordUsage: edge.recordUsage,
}));

const argv = process.argv;
const exitCode = process.exitCode;
const saved =
  '("reports"."status" = $1 or ("reports"."status" = $2 and "reports"."patterns" is not null))';

beforeEach(() => {
  process.argv = argv.slice(0, 2);
  process.exitCode = undefined;
  edge.processReport.mockResolvedValue(true);
  edge.isOverBudget.mockResolvedValue(false);
  edge.userCostCentsLastDay.mockResolvedValue(0);
  edge.query.mockResolvedValue({
    rows: [
      ["a", "owner-1"],
      ["b", "owner-2"],
      ["c", "owner-3"],
    ],
  });
});

afterEach(() => {
  process.argv = argv;
  process.exitCode = exitCode;
  vi.resetModules();
  vi.resetAllMocks();
});

test.each([
  { args: [], reclassify: false },
  { args: ["--keep-classes"], reclassify: false },
  { args: ["--reclassify"], reclassify: true },
])("the script selects saved reads with $args", async ({ args, reclassify }) => {
  process.argv.push(...args);
  edge.query.mockResolvedValue({ rows: [["a", "owner-1"]] });
  await import("./reread-reports.js");

  expect(edge.processReport).toHaveBeenCalledExactlyOnceWith("a", { findings: {} }, reclassify);
  expect(edge.recordUsage).toHaveBeenCalledExactlyOnceWith("owner-1", { findings: {} });
  const [sql, params] = edge.query.mock.calls[0]!;
  expect(params).toEqual(["done", "processing"]);
  expect(sql).toContain('select "reports"."id", "profiles"."owner_user_id"');
  expect(sql).toContain('inner join "profiles" on "profiles"."id" = "reports"."profile_id"');
  expect(sql).toContain(`where ${saved} order by "reports"."id"`);
});

test("successful re-reads set and clear the findings failure on the latest read job", async () => {
  edge.query.mockResolvedValueOnce({
    rows: [
      ["a", "owner-1"],
      ["b", "owner-2"],
    ],
  });
  edge.processReport.mockImplementationOnce(async (_id, usage: { findings: FindingsUsage }) => {
    usage.findings.failed = 1;
    return true;
  });
  await import("./reread-reports.js");

  const updates = edge.query.mock.calls.slice(1);
  expect(updates).toHaveLength(2);
  for (const [index, [sql, params]] of updates.entries()) {
    expect(sql).toContain('update "jobs" set "usage" =');
    expect(sql).toContain('"jobs"."usage" is not null');
    expect(sql).toContain('"jobs"."kind" =');
    expect(sql).toContain(`"jobs"."payload"->>'reportId'`);
    expect(sql).toContain('order by "jobs"."created_at" desc, "jobs"."id" desc limit');
    expect(params).toEqual(["process_report", index === 0 ? "a" : "b", 1]);
    expect(sql).not.toMatch(/updated_at|input_tokens|output_tokens|error/);
  }
  expect(updates[0]![0]).toContain(`jsonb_set("jobs"."usage", '{findings,failed}', '1')`);
  expect(updates[1]![0]).toContain("#- '{findings,failed}'");
});

test("a skipped or thrown re-read leaves the findings result unchanged", async () => {
  edge.processReport.mockResolvedValue(false).mockRejectedValueOnce(new Error("Read failed"));
  await import("./reread-reports.js");

  expect(edge.query.mock.calls.some(([sql]) => sql.startsWith('update "jobs"'))).toBe(false);
});

test("all reports finish with the exit code unset", async () => {
  await import("./reread-reports.js");

  expect(edge.info).toHaveBeenCalledExactlyOnceWith(
    "reread done=3 failed=0 skipped=0 stopped_by_budget=0",
  );
  expect(process.exitCode).toBeUndefined();
});

test("the script exits with code 1 when every read fails", async () => {
  edge.processReport.mockRejectedValue(new Error("Read failed"));
  await import("./reread-reports.js");

  expect(edge.info).toHaveBeenCalledExactlyOnceWith(
    "reread done=0 failed=3 skipped=0 stopped_by_budget=0",
  );
  expect(process.exitCode).toBe(1);
});

test("one failed read sets exit code 1 even when later reads succeed", async () => {
  edge.processReport.mockRejectedValueOnce(new Error("Read failed"));
  await import("./reread-reports.js");

  expect(edge.info).toHaveBeenCalledExactlyOnceWith(
    "reread done=2 failed=1 skipped=0 stopped_by_budget=0",
  );
  expect(process.exitCode).toBe(1);
});

test("skipped reads alone leave the exit code unset", async () => {
  edge.processReport.mockResolvedValue(false);
  await import("./reread-reports.js");

  expect(edge.info).toHaveBeenCalledExactlyOnceWith(
    "reread done=0 failed=0 skipped=3 stopped_by_budget=0",
  );
  expect(process.exitCode).toBeUndefined();
});

test("an empty selection prints zero counts and leaves the exit code unset", async () => {
  edge.query.mockResolvedValue({ rows: [] });
  await import("./reread-reports.js");

  expect(edge.info).toHaveBeenCalledExactlyOnceWith(
    "reread done=0 failed=0 skipped=0 stopped_by_budget=0",
  );
  expect(process.exitCode).toBeUndefined();
});

test("a budget stop preserves each earlier outcome in the summary", async () => {
  edge.query.mockResolvedValueOnce({
    rows: [
      ["a", "owner-1"],
      ["b", "owner-2"],
      ["c", "owner-3"],
      ["d", "owner-4"],
      ["e", "owner-5"],
    ],
  });
  edge.processReport
    .mockResolvedValueOnce(true)
    .mockRejectedValueOnce(new Error("Read failed"))
    .mockResolvedValueOnce(false);
  edge.userCostCentsLastDay.mockImplementation(async (owner: string) =>
    owner === "owner-4" ? 200 : 0,
  );
  await import("./reread-reports.js");

  expect(edge.info).toHaveBeenCalledExactlyOnceWith(
    "reread done=1 failed=1 skipped=1 stopped_by_budget=2",
  );
  expect(process.exitCode).toBe(1);
});

test("the monthly cap stops the run before the first read", async () => {
  edge.isOverBudget.mockResolvedValue(true);
  await import("./reread-reports.js");

  expect(edge.processReport).not.toHaveBeenCalled();
  expect(edge.recordUsage).not.toHaveBeenCalled();
  expect(edge.warn).toHaveBeenCalledExactlyOnceWith(
    "reread stopped at monthly cap report=a, 3 reports not read, run again with --from=a",
  );
  expect(edge.info).toHaveBeenCalledExactlyOnceWith(
    "reread done=0 failed=0 skipped=0 stopped_by_budget=3",
  );
  expect(process.exitCode).toBe(1);
});

test("a failed read records owner usage before the next monthly check", async () => {
  edge.processReport.mockRejectedValueOnce(new Error("Read failed"));
  edge.isOverBudget.mockResolvedValueOnce(false).mockResolvedValueOnce(true);
  await import("./reread-reports.js");

  expect(edge.processReport).toHaveBeenCalledExactlyOnceWith("a", { findings: {} }, false);
  expect(edge.recordUsage).toHaveBeenCalledExactlyOnceWith("owner-1", { findings: {} });
  expect(edge.warn).toHaveBeenCalledExactlyOnceWith(
    "reread stopped at monthly cap report=b, 2 reports not read, run again with --from=b",
  );
  const [sql, params] = edge.query.mock.calls[1]!;
  expect(sql).toContain('update "reports" set "status" = $1');
  expect(sql).toContain('"reports"."id" = $2 and not exists (select');
  expect(sql).toContain(`"jobs"."payload"->>'reportId' in ($3)`);
  expect(sql).toContain('"jobs"."status" in ($4, $5, $6)');
  expect(params).toEqual(["done", "a", "a", "queued", "running", "paused_budget"]);
  expect(edge.info).toHaveBeenCalledExactlyOnceWith(
    "reread done=0 failed=1 skipped=0 stopped_by_budget=2",
  );
  expect(process.exitCode).toBe(1);
});

test("the second owner's daily cap stops all remaining reads", async () => {
  edge.userCostCentsLastDay.mockImplementation(async (owner: string) =>
    owner === "owner-2" ? 200 : 199,
  );
  await import("./reread-reports.js");

  expect(edge.processReport).toHaveBeenCalledExactlyOnceWith("a", { findings: {} }, false);
  expect(edge.recordUsage).toHaveBeenCalledExactlyOnceWith("owner-1", { findings: {} });
  expect(edge.warn).toHaveBeenCalledExactlyOnceWith(
    "reread stopped at daily cap report=b, 2 reports not read, run again with --from=b",
  );
  expect(edge.info).toHaveBeenCalledExactlyOnceWith(
    "reread done=1 failed=0 skipped=0 stopped_by_budget=2",
  );
  expect(process.exitCode).toBe(1);
});

test.each(["--reclasify", "unexpected"])("%s fails before any query", async (arg) => {
  process.argv.push(arg);
  await expect(import("./reread-reports.js")).rejects.toThrow();
  expect(edge.query).not.toHaveBeenCalled();
});

test.each([{ args: ["--from=b"] }, { args: ["--from", "b"] }])(
  "$args includes the stopped report and works with --reclassify",
  async ({ args }) => {
    process.argv.push(...args, "--reclassify");
    edge.query.mockResolvedValue({ rows: [["b", "owner-2"]] });
    await import("./reread-reports.js");

    const [sql, params] = edge.query.mock.calls[0]!;
    expect(params).toEqual(["done", "processing", "b"]);
    expect(sql).toContain(`where (${saved} and "reports"."id" >= $3) order by "reports"."id"`);
    expect(edge.processReport).toHaveBeenCalledExactlyOnceWith("b", { findings: {} }, true);
    expect(edge.recordUsage).toHaveBeenCalledExactlyOnceWith("owner-2", { findings: {} });
  },
);
