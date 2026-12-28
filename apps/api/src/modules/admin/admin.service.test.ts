import Anthropic from "@anthropic-ai/sdk";
import { policyVersion } from "@mediwise/shared";
import { afterEach, expect, test, vi } from "vitest";
import { stoppedUploadMessage, uncheckedFilesMessage } from "../../common/problem-copy.js";
import { log } from "../../middleware/logger.js";
import {
  alertsFor,
  errorClass,
  getCreditHistory,
  kindOf,
  ledgerFilter,
  listFailedReads,
  logAlerts,
  retryFailedReport,
} from "./admin.service.js";

const now = new Date("2026-10-14T05:00:00Z");
const at = (iso: string) => new Date(iso);

const dailyLimitMessage =
  "You reached your limit for reading reports today. After the limit resets, upload the report again.";
const pageTooLongMessage =
  "One page has more than 30,000 characters. Upload photos of the pages instead of the PDF.";

test.each([
  [stoppedUploadMessage, "replaced"],
  [dailyLimitMessage, "daily_limit"],
  [pageTooLongMessage, "page_too_long"],
  ["You reached your limit for reading reports today. Try again tomorrow.", "daily_limit"],
  ["We could not read this report. Upload clearer photos or a smaller PDF.", "read_stopped"],
  ["This file is damaged or is not a PDF. Upload the report again.", "unreadable_file"],
])("after deletion of unchecked files the job error %s gives %s", (jobError, expected) => {
  expect(errorClass(uncheckedFilesMessage, jobError)).toBe(expected);
});

function claudeError(
  status: number,
  type: string,
  message: string,
  details?: Record<string, string>,
) {
  return Anthropic.APIError.generate(
    status,
    { type: "error", error: { type, message, details } },
    undefined,
    new Headers({ "request-id": "req_x" }),
    { request: { method: "post", url: "https://api.anthropic.com/v1/messages" } },
  ).message;
}

const ledgerRow = (reason: string, delta: number, createdAt: string, extra = {}) => ({
  id: `${reason}-${createdAt}`,
  createdAt: at(createdAt),
  userId: "user-a",
  reason,
  fromReport: reason === "upload",
  delta,
  amountPaise: null,
  profiles: 2,
  ...extra,
});

const listAbandonedReportIds = vi.hoisted(() =>
  vi.fn<() => Promise<string[]>>().mockResolvedValue([]),
);
const countRecentReads = vi.hoisted(() =>
  vi
    .fn<(since: Date) => Promise<{ failed: number; total: number }>>()
    .mockResolvedValue({ failed: 0, total: 0 }),
);

vi.mock("./admin.repo.js", () => ({
  countRecentReads,
  listAbandonedReportIds,
  findQueue: async () => ({ depth: 1, oldestAt: new Date("2026-10-14T04:00:00Z") }),
  listFailedReports: async () => [
    {
      id: "r1",
      status: "failed",
      createdAt: new Date("2026-10-13T00:00:00Z"),
      reportError: "This file is already in your reports.",
      jobError: claudeError(402, "billing_error", "Billing failed"),
      canRetry: true,
    },
    {
      id: "r2",
      status: "failed",
      createdAt: new Date("2026-10-12T00:00:00Z"),
      reportError: null,
      jobError: null,
      canRetry: false,
    },
    {
      id: "r3",
      status: "failed",
      createdAt: new Date("2026-10-11T00:00:00Z"),
      reportError: null,
      jobError: claudeError(401, "authentication_error", "invalid x-api-key: sk-ant-test-only"),
      canRetry: true,
    },
    {
      id: "r4",
      createdAt: new Date("2026-10-10T00:00:00Z"),
      status: "done",
      narrativeFailed: true,
      findingsFailed: true,
      reportError: null,
      jobError: null,
      canRetry: true,
    },
    {
      id: "r5",
      createdAt: new Date("2026-10-09T00:00:00Z"),
      status: "done",
      narrativeFailed: false,
      findingsFailed: true,
      reportError: null,
      jobError: null,
      canRetry: true,
    },
  ],
  listLedgerEvents: async (_filter: unknown, reasons: string[]) =>
    reasons.includes("questions")
      ? [ledgerRow("questions", -1, "2026-10-12T00:00:00Z")]
      : [
          ledgerRow("purchase", 5, "2026-10-13T00:00:00Z", { amountPaise: 19900 }),
          ledgerRow("upload", -1, "2026-10-12T00:00:00Z"),
        ],
  listChargedQuestions: async () => [
    { id: "q1", createdAt: at("2026-10-13T06:00:00Z"), userId: "user-a", profiles: 2 },
  ],
  sumLedger: async () => [
    { reason: "grant", fromReport: false, events: 1, credits: 5, amountPaise: 0 },
    { reason: "purchase", fromReport: false, events: 2, credits: 25, amountPaise: 79800 },
    { reason: "upload", fromReport: true, events: 3, credits: -3, amountPaise: 0 },
    { reason: "refund", fromReport: true, events: 1, credits: 1, amountPaise: 0 },
    { reason: "refund", fromReport: false, events: 1, credits: -5, amountPaise: 0 },
    { reason: "questions", fromReport: false, events: 2, credits: -2, amountPaise: 0 },
  ],
  countChargedQuestions: async () => 7,
  findReportOwner: async (id: string) => (id === "r1" ? "user-a" : undefined),
}));

vi.mock("../consents/consents.repo.js", () => ({
  listConsentsByUser: async () => [{ kind: "health_data", policyVersion, withdrawnAt: null }],
}));

const requeueFailedReport = vi.hoisted(() =>
  vi.fn(async (_owner: string, _id: string, check: (uploads: number, waiting: number) => void) =>
    check(10, 0),
  ),
);
vi.mock("../reports/reports.repo.js", () => ({
  findReportById: async () => ({ status: "failed" }),
  listReportFiles: async () => [{ storagePath: "r1/0.jpg", mime: "image/jpeg" }],
  requeueFailedReport,
}));

const readFileHeader = vi.hoisted(() => vi.fn(async () => Buffer.from([0xff, 0xd8, 0xff])));
vi.mock("../../lib/storage.js", () => ({ readFileHeader }));

const listJobsThisMonth = vi.hoisted(() => vi.fn().mockResolvedValue([]));
vi.mock("../spend/spend.repo.js", () => ({
  listJobsThisMonth,
  listQuestionsThisMonth: async () => [],
  findPurchasesThisMonth: async () => ({ purchases: 0, revenuePaise: 0 }),
}));

afterEach(() => {
  vi.restoreAllMocks();
  countRecentReads.mockReset().mockResolvedValue({ failed: 0, total: 0 });
});

const minute = 60_000;

test("the spend alert holds from 80 percent of the monthly cap", () => {
  expect(alertsFor(1599, 2000, null)).toEqual([]);
  expect(alertsFor(1600, 2000, null)).toEqual(["spend"]);
  expect(alertsFor(2500, 2000, null)).toEqual(["spend"]);
});

test("the queue alert holds when a queued job is older than 30 minutes", () => {
  expect(alertsFor(0, 2000, 30 * minute)).toEqual([]);
  expect(alertsFor(0, 2000, 30 * minute + 1)).toEqual(["queue"]);
  expect(alertsFor(1600, 2000, 31 * minute)).toEqual(["spend", "queue"]);
});

test("a stopped upload is classified as replaced", () => {
  expect(errorClass(stoppedUploadMessage, null)).toBe("replaced");
});

test("a failed read gets a fixed error class, never its raw error text", () => {
  expect(errorClass("This file is damaged or is not a PDF. Upload the report again.", null)).toBe(
    "unreadable_file",
  );
  expect(errorClass("We found no lab values in this file. Upload a lab report.", null)).toBe(
    "no_values",
  );
  expect(errorClass("We found no lab values in this report. Upload a lab report.", null)).toBe(
    "no_values",
  );
  expect(errorClass("This file is already in your reports.", null)).toBe("duplicate");
  expect(
    errorClass(
      "This file was already in your reports. If you deleted that report, upload the file again.",
      null,
    ),
  ).toBe("duplicate");
  expect(
    errorClass(
      "Each file in this upload was already in your reports. If you deleted a report with one of these files, upload that file again.",
      null,
    ),
  ).toBe("duplicate");
  expect(errorClass(pageTooLongMessage, null)).toBe("page_too_long");
  expect(errorClass(dailyLimitMessage, null)).toBe("daily_limit");
  expect(errorClass("You have no report credits left.", null)).toBe("no_credits");
  expect(
    errorClass("You reached your limit for reading reports today. Try again tomorrow.", null),
  ).toBe("daily_limit");
  expect(
    errorClass("We could not read this report. Upload clearer photos or a smaller PDF.", null),
  ).toBe("read_stopped");
  expect(
    errorClass("These files are larger than 40 MB together. Upload a smaller PDF.", null),
  ).toBe("too_large");
  const generic = "We could not read this report. Try again in a few minutes.";
  expect(errorClass(generic, "The worker stopped while running this job")).toBe("worker_stopped");
  expect(errorClass(generic, "Cannot read properties of undefined")).toBe("unexpected");
  expect(errorClass(null, null)).toBe("unexpected");
});

test.each([
  [claudeError(401, "authentication_error", "invalid x-api-key"), "claude_key"],
  [claudeError(403, "permission_error", "Access denied"), "claude_key"],
  [claudeError(402, "billing_error", "Billing failed"), "claude_billing"],
  [claudeError(400, "invalid_request_error", "Your credit balance is too low."), "claude_billing"],
  [
    claudeError(400, "invalid_request_error", "You reached your specified API usage limits."),
    "claude_billing",
  ],
  [
    claudeError(
      400,
      "invalid_request_error",
      "You reached your specified workspace API usage limits.",
    ),
    "claude_billing",
  ],
  [
    claudeError(429, "rate_limit_error", "Limit reached", {
      error_code: "contract_spend_limit_reached",
    }),
    "claude_billing",
  ],
  [
    claudeError(429, "rate_limit_error", "Limit reached", {
      error_code: "enforced_spend_limit_reached",
      scope: "workspace",
    }),
    "claude_billing",
  ],
  [claudeError(429, "rate_limit_error", "Too many requests"), "upstream"],
  [claudeError(529, "overloaded_error", "Overloaded"), "upstream"],
  [claudeError(400, "invalid_request_error", "Missing messages"), "unexpected"],
  [claudeError(400, "invalid_request_error", "Organization on hold"), "unexpected"],
  [
    claudeError(400, "invalid_request_error", "Your credit balance is too low.", {
      error_code: "organization_on_hold",
    }),
    "claude_on_hold",
  ],
  ["401 Unauthorized", "unexpected"],
  ["Invalid API key", "unexpected"],
  ["402 Payment Required", "unexpected"],
  ["403 Forbidden", "unexpected"],
])("the job error '%s' is classified as %s", (jobError, expected) => {
  expect(errorClass(uncheckedFilesMessage, jobError)).toBe(expected);
  const reportError = "We could not read this report. Try again in a few minutes.";
  expect(errorClass(reportError, jobError)).toBe(expected);
});

test.each([undefined, "https://example.com/appeal"])(
  "only a job error identifies an organization hold with appeal URL %s",
  (appealUrl) => {
    const message = claudeError(400, "invalid_request_error", "Organization on hold", {
      error_code: "organization_on_hold",
      ...(appealUrl ? { appeal_url: appealUrl } : {}),
    });
    expect(errorClass(null, message)).toBe("claude_on_hold");
    expect(errorClass(message, null)).toBe("unexpected");
  },
);

test("only job errors can identify a Claude key or billing problem", () => {
  expect(errorClass(claudeError(401, "authentication_error", "invalid x-api-key"), null)).toBe(
    "unexpected",
  );
  expect(errorClass(claudeError(402, "billing_error", "Billing failed"), null)).toBe("unexpected");
});

test("a refund with a report returns a read credit, a refund without one takes back a purchase", () => {
  expect(kindOf({ reason: "refund", fromReport: true })).toBe("refund");
  expect(kindOf({ reason: "refund", fromReport: false })).toBe("purchase_refund");
  expect(kindOf({ reason: "upload", fromReport: true })).toBe("upload");
});

test("the date filter covers whole UTC days, the to day included", () => {
  expect(ledgerFilter({ from: "2026-10-01", to: "2026-10-14", userId: "u" })).toEqual({
    from: new Date("2026-10-01T00:00:00Z"),
    to: new Date("2026-10-15T00:00:00Z"),
    userId: "u",
  });
  expect(ledgerFilter({})).toEqual({ from: undefined, to: undefined, userId: undefined });
});

test("the credit history totals each kind and keeps report credits apart from question packs", async () => {
  const history = await getCreditHistory({});

  expect(history.reportCredits.totals).toEqual([
    { kind: "grant", events: 1, credits: 5, amountPaise: 0 },
    { kind: "purchase", events: 2, credits: 25, amountPaise: 79800 },
    { kind: "upload", events: 3, credits: -3, amountPaise: 0 },
    { kind: "refund", events: 1, credits: 1, amountPaise: 0 },
    { kind: "purchase_refund", events: 1, credits: -5, amountPaise: 0 },
  ]);
  expect(history.questionPacks.totals).toEqual([
    { kind: "questions", events: 2, credits: -2, amountPaise: 0 },
    { kind: "question", events: 7, credits: 0, amountPaise: 0 },
  ]);
  expect(history.reportCredits.events.map((e) => [e.kind, e.credits, e.amountPaise])).toEqual([
    ["purchase", 5, 19900],
    ["upload", -1, null],
  ]);
  expect(history.questionPacks.events.map((e) => [e.kind, e.credits, e.profiles])).toEqual([
    ["question", null, 2],
    ["questions", -1, 2],
  ]);
});

test("the failed reads carry an error class, never the raw error text", async () => {
  expect(await listFailedReads()).toEqual([
    {
      id: "r1",
      createdAt: "2026-10-13T00:00:00.000Z",
      errorClass: "duplicate",
      canRetry: true,
      failedSteps: [],
    },
    {
      id: "r2",
      createdAt: "2026-10-12T00:00:00.000Z",
      errorClass: "unexpected",
      canRetry: false,
      failedSteps: [],
    },
    {
      id: "r3",
      createdAt: "2026-10-11T00:00:00.000Z",
      errorClass: "claude_key",
      canRetry: true,
      failedSteps: [],
    },
    {
      id: "r4",
      createdAt: "2026-10-10T00:00:00.000Z",
      errorClass: "unexpected",
      canRetry: false,
      failedSteps: ["narrative", "findings"],
    },
    {
      id: "r5",
      createdAt: "2026-10-09T00:00:00.000Z",
      errorClass: "unexpected",
      canRetry: false,
      failedSteps: ["findings"],
    },
  ]);
});

test("the alert check writes one structured warning per alert, at most every 15 minutes", async () => {
  const warn = vi.spyOn(log, "warn").mockImplementation(() => undefined);
  await logAlerts(now);
  await logAlerts(new Date(now.getTime() + 14 * minute));

  expect(warn.mock.calls).toEqual([["alert kind=queue depth=1 oldest_minutes=60"]]);

  warn.mockClear();
  const ids = Array.from({ length: 11 }, (_, i) => `r${i + 1}`);
  listAbandonedReportIds.mockResolvedValueOnce(ids).mockResolvedValueOnce(ids);
  await logAlerts(new Date(now.getTime() + 15 * minute));
  await logAlerts(new Date(now.getTime() + 30 * minute));

  const line = "alert kind=abandoned reports=11 ids=r1,r2,r3,r4,r5,r6,r7,r8,r9,r10";
  expect(warn.mock.calls.filter(([message]) => message === line)).toEqual([[line], [line]]);
});

test("four failed reads in 30 minutes stay silent and five trigger a warning", async () => {
  vi.resetModules();
  const { logAlerts } = await import("./admin.service.js");
  const { log } = await import("../../middleware/logger.js");
  const warn = vi.spyOn(log, "warn").mockImplementation(() => undefined);
  countRecentReads
    .mockResolvedValueOnce({ failed: 4, total: 4 })
    .mockResolvedValueOnce({ failed: 5, total: 12 });

  await logAlerts(now);
  expect(warn.mock.calls).toEqual([["alert kind=queue depth=1 oldest_minutes=60"]]);
  await logAlerts(new Date(now.getTime() + 15 * minute));
  await logAlerts(new Date(now.getTime() + 29 * minute));

  expect(warn).toHaveBeenCalledWith("alert kind=failed_reads failed=5 total=12");
  expect(countRecentReads.mock.calls).toEqual([
    [new Date(now.getTime() - 30 * minute)],
    [new Date(now.getTime() - 15 * minute)],
  ]);
});

test("a failed read count query logs a safe error and preserves the other alerts", async () => {
  vi.resetModules();
  const { logAlerts } = await import("./admin.service.js");
  const { log } = await import("../../middleware/logger.js");
  const warn = vi.spyOn(log, "warn").mockImplementation(() => undefined);
  const error = vi.spyOn(log, "error").mockImplementation(() => undefined);
  listJobsThisMonth.mockResolvedValueOnce([{ outputTokens: 1_600_000 }]);
  listAbandonedReportIds.mockResolvedValueOnce(["r1"]);
  countRecentReads.mockRejectedValueOnce(
    Object.assign(new Error("Count failed\nparams: private"), { params: [] }),
  );

  await logAlerts(now);

  expect(error.mock.calls).toEqual([["alert kind=failed_reads error=Count failed"]]);
  expect(warn.mock.calls).toEqual([
    ["alert kind=spend month_cents=1600 cap_cents=2000 share=0.80"],
    ["alert kind=queue depth=1 oldest_minutes=60"],
    ["alert kind=abandoned reports=1 ids=r1"],
  ]);
});

test("a failed abandoned report query logs a safe error and preserves other alerts", async () => {
  vi.resetModules();
  const { logAlerts } = await import("./admin.service.js");
  const { log } = await import("../../middleware/logger.js");
  const warn = vi.spyOn(log, "warn").mockImplementation(() => undefined);
  const error = vi.spyOn(log, "error").mockImplementation(() => undefined);
  listJobsThisMonth.mockResolvedValueOnce([{ outputTokens: 1_600_000 }]);
  listAbandonedReportIds.mockRejectedValueOnce(
    Object.assign(new Error("Query failed\nparams: private"), { params: [] }),
  );
  countRecentReads.mockResolvedValueOnce({ failed: 6, total: 9 });

  await logAlerts(now);

  expect(error).toHaveBeenCalledWith("alert kind=abandoned error=Query failed");
  expect(warn).toHaveBeenCalledTimes(3);
  expect(warn).toHaveBeenCalledWith("alert kind=spend month_cents=1600 cap_cents=2000 share=0.80");
  expect(warn).toHaveBeenCalledWith("alert kind=queue depth=1 oldest_minutes=60");
  expect(warn).toHaveBeenCalledWith("alert kind=failed_reads failed=6 total=9");
});

test("an operator can retry a failed report at the owner's daily limit", async () => {
  await retryFailedReport("r1");
  expect(requeueFailedReport).toHaveBeenCalledWith("user-a", "r1", expect.any(Function), true);
});

test("a retry of a report that does not exist is a 404", async () => {
  await expect(retryFailedReport("missing")).rejects.toMatchObject({ status: 404 });
});

test("an operator cannot retry a HEIC renamed to JPEG", async () => {
  requeueFailedReport.mockClear();
  readFileHeader.mockResolvedValueOnce(Buffer.from("000000246674797068656963", "hex"));
  await expect(retryFailedReport("r1")).rejects.toMatchObject({ status: 422 });
  expect(requeueFailedReport).not.toHaveBeenCalled();
});

test.each([
  "You reached your limit for reading reports in the last 30 days. Try again later.",
  "You reached your limit for reading reports in the last 30 days. After the limit resets, upload the report again.",
])("admin classifies '%s' as a 30-day limit", (message) => {
  expect(errorClass(message, null)).toBe("month_limit");
});

test("the page limit has its own failure category", () => {
  const message = "This report has more than 100 pages. Upload 100 pages or fewer.";
  expect(errorClass(message, "Connection lost")).toBe("page_limit");
  expect(errorClass(null, message)).toBe("page_limit");
});
