import Anthropic from "@anthropic-ai/sdk";
import { Hono } from "hono";
import { contextStorage } from "hono/context-storage";
import { readFile } from "node:fs/promises";
import { setImmediate } from "node:timers/promises";
import { beforeEach, expect, onTestFinished, test, vi } from "vitest";
import { ReadStoppedError } from "../../common/errors.js";
import { claudeUser } from "../../lib/claude-user.js";
import * as poppler from "../../lib/poppler.js";
import type { AuthEnv } from "../../middleware/auth.js";
import { log } from "../../middleware/logger.js";
import {
  callTool,
  extractionAllowance,
  extractReport,
  jobCostLimit,
  mapMarkers,
  mappingAllowance,
  markerAliases,
  printedAge,
  printedRange,
  printedValue,
  readPages,
  withJobRead,
} from "./extraction.service.js";
import { addUnrecordedCall, reportUsage, stepUsage } from "./extraction.usage.js";

const edge = vi.hoisted(() => ({
  create: vi.fn(),
  listUserJobsLastDay: vi.fn(),
  listUserJobsLast30Days: vi.fn(),
  insertLostUsage: vi.fn(),
  deleteUsageEstimate: vi.fn(),
}));

vi.mock("../spend/spend.repo.js", () => ({
  insertLostUsage: edge.insertLostUsage,
  deleteUsageEstimate: edge.deleteUsageEstimate,
  listUserJobsLastDay: edge.listUserJobsLastDay,
  listUserJobsLast30Days: edge.listUserJobsLast30Days,
  listUserQuestionsLast30Days: async () => [],
}));

vi.mock("../../lib/anthropic.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../lib/anthropic.js")>()),
  anthropic: { messages: { create: edge.create } },
}));

beforeEach(() => {
  edge.create.mockReset();
  edge.insertLostUsage.mockReset().mockResolvedValue(undefined);
  edge.deleteUsageEstimate.mockReset().mockResolvedValue(undefined);
  edge.listUserJobsLastDay.mockReset();
  edge.listUserJobsLast30Days.mockReset().mockResolvedValue([]);
});

function connectionError(code: string, syscall: string) {
  const cause = Object.assign(new Error(code), { code, syscall });
  return new Anthropic.APIConnectionError({ cause: new TypeError("fetch failed", { cause }) });
}

const recordTool: Anthropic.Tool = { name: "record", input_schema: { type: "object" } };
const panel: Anthropic.TextBlockParam = { type: "text", text: "Test panel!" };
const textTokens = 34;
const cacheWriteTokens = 29;

const recordResponse = {
  content: [{ type: "tool_use", name: "record", input: { ok: true } }],
  usage: { input_tokens: 10, output_tokens: 5 },
};

test.each([
  { outcome: "success", error: null, recorded: true },
  { outcome: "timeout", error: new Anthropic.APIConnectionTimeoutError(), recorded: true },
  { outcome: "refusal", error: connectionError("ECONNREFUSED", "connect"), recorded: false },
])("a job deletes its estimate after $outcome", async ({ error, recorded }) => {
  const usage = reportUsage();
  usage.extract = { ...stepUsage("claude-sonnet-5-5"), outputTokens: 20 };
  const events: string[] = [];
  edge.listUserJobsLastDay.mockResolvedValue([]);
  edge.listUserJobsLast30Days.mockImplementationOnce(async () => {
    await setImmediate();
    events.push("checked");
    return [];
  });
  edge.insertLostUsage.mockImplementation(async () => {
    await setImmediate();
    events.push("insert");
  });
  edge.create.mockImplementation(async () => {
    events.push("create");
    await setImmediate();
    events.push("settled");
    if (error) throw error;
    return recordResponse;
  });
  const snapshots: (typeof usage.extract)[] = [];
  const saveUsage = async () => {
    const saved = structuredClone(usage.extract);
    await setImmediate();
    events.push("saved");
    snapshots.push(saved);
  };
  edge.deleteUsageEstimate.mockImplementation(async () => {
    events.push("delete");
  });

  const read = () => callTool(recordTool, "Use record.", [panel], usage.extract);
  const result = claudeUser.run("worker", () => withJobRead("owner", usage, read, { saveUsage }));
  if (error) await expect(result).rejects.toBe(error);
  else await expect(result).resolves.toEqual({ ok: true });

  expect(events).toEqual([
    "checked",
    "insert",
    "create",
    "settled",
    ...(recorded ? ["saved"] : []),
    "delete",
  ]);
  const estimate = reportUsage();
  estimate.narrative = stepUsage(usage.extract.model);
  addUnrecordedCall(estimate.narrative, edge.create.mock.calls[0]![0]);
  const [owner, row] = edge.insertLostUsage.mock.calls[0]!;
  expect(owner).toBe("owner");
  expect(row).toMatchObject({ estimate: true, usage: estimate });
  expect(row.id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  expect(edge.deleteUsageEstimate).toHaveBeenCalledExactlyOnceWith(row.id);
  expect(snapshots).toEqual(recorded ? [usage.extract] : []);
  if (!error) expect(usage.extract).toMatchObject({ inputTokens: 10, outputTokens: 25 });
  else expect(usage.extract.unrecordedCalls).toBe(recorded ? 1 : undefined);
});

function apiError(status: number) {
  return new Anthropic.APIError(status, {}, "Unavailable", new Headers());
}

function useRetryClock() {
  vi.useFakeTimers();
  onTestFinished(() => {
    vi.useRealTimers();
  });
}

async function expectRetryAfterOneSecond() {
  await vi.advanceTimersByTimeAsync(999);
  expect(edge.create).toHaveBeenCalledOnce();
  expect(edge.deleteUsageEstimate).toHaveBeenCalledOnce();
  await vi.advanceTimersByTimeAsync(1);
  expect(edge.create).toHaveBeenCalledTimes(2);
}

test.each([
  { step: "narrative", status: 500 },
  { step: "findings", status: 502 },
  { step: "narrative", status: 503 },
  { step: "findings", status: 503 },
] as const)("a $step retry after $status counts both calls", async ({ step, status }) => {
  const usage = reportUsage();
  const input = { text: "The sample is in range." };
  edge.listUserJobsLastDay.mockResolvedValue([]);
  edge.create.mockRejectedValueOnce(apiError(status)).mockResolvedValueOnce({
    ...recordResponse,
    content: [{ type: "tool_use", name: "record", input }],
  });
  const saved: (typeof usage.narrative)[] = [];
  const saveUsage = async () => {
    saved.push(structuredClone(usage[step]));
  };
  const read = () => callTool(recordTool, "Use record.", [panel], usage[step]);

  useRetryClock();
  const result = withJobRead("owner", usage, read, { saveUsage });
  await expectRetryAfterOneSecond();
  await expect(result).resolves.toEqual(input);
  expect(edge.create.mock.calls[1]).toEqual(edge.create.mock.calls[0]);
  const first = stepUsage(usage[step].model);
  addUnrecordedCall(first, edge.create.mock.calls[0]![0]);
  expect(saved).toEqual([first, { ...first, inputTokens: 10, outputTokens: 5 }]);
  const ids = edge.insertLostUsage.mock.calls.map(([, row]) => row.id);
  expect(ids).toHaveLength(2);
  expect(new Set(ids).size).toBe(2);
  expect(edge.deleteUsageEstimate.mock.calls).toEqual(ids.map((id) => [id]));
});

test("a second findings 503 reaches the caller after two possible charges", async () => {
  const usage = reportUsage();
  const last = apiError(503);
  edge.listUserJobsLastDay.mockResolvedValue([]);
  edge.create.mockRejectedValueOnce(apiError(503)).mockRejectedValue(last);
  const read = () => callTool(recordTool, "Use record.", [panel], usage.findings);

  useRetryClock();
  const failed = expect(withJobRead("owner", usage, read)).rejects.toBe(last);
  await vi.runAllTimersAsync();
  await failed;
  expect(edge.create).toHaveBeenCalledTimes(2);
  expect(usage.findings.unrecordedCalls).toBe(2);
  expect(edge.deleteUsageEstimate).toHaveBeenCalledTimes(2);
});

test.each(["classify", "extract"] as const)("a job sends %s only once on a 503", async (step) => {
  const usage = reportUsage();
  const error = apiError(503);
  edge.listUserJobsLastDay.mockResolvedValue([]);
  edge.create.mockRejectedValue(error);
  const read = () => callTool(recordTool, "Use record.", [panel], usage[step]);

  const call = claudeUser.run("owner", () => withJobRead("owner", usage, read));
  await expect(call).rejects.toBe(error);
  expect(edge.create).toHaveBeenCalledOnce();
});

test.each(["classify", "extract", "findings"] as const)(
  "a script reread retries %s once after a 503",
  async (step) => {
    useRetryClock();
    const usage = reportUsage()[step];
    edge.create.mockRejectedValueOnce(apiError(503)).mockResolvedValueOnce(recordResponse);
    const read = () => callTool(recordTool, "Use record.", [panel], usage);
    const result = claudeUser.run("owner", read);

    await expectRetryAfterOneSecond();
    await expect(result).resolves.toEqual({ ok: true });
    expect(usage).toMatchObject({ unrecordedCalls: 1, inputTokens: 10, outputTokens: 5 });
    expect(edge.insertLostUsage.mock.calls.map(([owner]) => owner)).toEqual([null, null]);
    expect(edge.deleteUsageEstimate).toHaveBeenCalledTimes(2);
  },
);

test.each([true, false])("a request retries a 503 once (signed in: %s)", async (signedIn) => {
  useRetryClock();
  const usage = reportUsage().findings;
  edge.create.mockRejectedValueOnce(apiError(503)).mockResolvedValueOnce(recordResponse);
  const app = new Hono<AuthEnv>().use(contextStorage()).get("/", async (c) => {
    if (signedIn) c.set("userId", "owner");
    const result = await callTool(recordTool, "Use record.", [panel], usage);
    return c.json({ result });
  });

  const request = app.request("/");
  await expectRetryAfterOneSecond();
  const response = await request;
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({ result: { ok: true } });
  expect(usage).toMatchObject({ unrecordedCalls: 1, inputTokens: 10, outputTokens: 5 });
  expect(edge.insertLostUsage).toHaveBeenCalledTimes(2);
  expect(edge.deleteUsageEstimate).toHaveBeenCalledTimes(2);
});

test.each([apiError(504), Object.assign(new Error("Unavailable"), { status: 503 })])(
  "a job does not retry a narrative for %s",
  async (error) => {
    const usage = reportUsage();
    edge.listUserJobsLastDay.mockResolvedValue([]);
    edge.create.mockRejectedValue(error);
    const read = () => callTool(recordTool, "Use record.", [panel], usage.narrative);

    await expect(withJobRead("owner", usage, read)).rejects.toBe(error);
    expect(edge.create).toHaveBeenCalledOnce();
  },
);

test("a narrative 503 cannot start a retry that would reach the daily limit", async () => {
  const usage = reportUsage();
  usage.narrative = stepUsage("claude-sonnet-5-5");
  edge.listUserJobsLastDay.mockResolvedValue([
    { usage: null, inputTokens: 0, outputTokens: 180_000 },
  ]);
  edge.create.mockRejectedValue(apiError(503));
  const read = () => callTool(recordTool, "Use record.", [panel], usage.narrative);

  useRetryClock();
  const failed = expect(withJobRead("owner", usage, read)).rejects.toStrictEqual(
    new ReadStoppedError("daily_limit"),
  );
  await vi.runAllTimersAsync();
  await failed;
  expect(edge.create).toHaveBeenCalledOnce();
  expect(edge.insertLostUsage).toHaveBeenCalledOnce();
  expect(usage.narrative.unrecordedCalls).toBe(1);
});

test("a call without a job or request retries a 503 once without estimate storage", async () => {
  useRetryClock();
  const usage = reportUsage().narrative;
  const last = apiError(503);
  edge.create.mockRejectedValueOnce(apiError(503)).mockRejectedValue(last);
  const call = callTool(recordTool, "Use record.", [panel], usage);
  const outcome = call.catch((error: unknown) => error);
  await vi.runAllTimersAsync();
  expect(edge.create).toHaveBeenCalledTimes(2);
  expect(await outcome).toBe(last);
  expect(usage.unrecordedCalls).toBe(2);
  expect(edge.insertLostUsage).not.toHaveBeenCalled();
  expect(edge.deleteUsageEstimate).not.toHaveBeenCalled();
});

test.each([
  { source: "request", owner: "request-user" },
  { source: "anonymous request", owner: null },
  { source: "operator reread", owner: null },
  { source: "operator retry", owner: null },
])("a call from $source saves the estimate for $owner", async ({ source, owner }) => {
  const usage = reportUsage();
  edge.create.mockResolvedValue(recordResponse);
  const read = () => callTool(recordTool, "Use record.", [panel], usage.extract);
  const app = new Hono<AuthEnv>().use(contextStorage()).get("/", async (c) => {
    if (source !== "anonymous request") c.set("userId", "request-user");
    if (source === "operator reread") await claudeUser.run("report-owner", read);
    else if (source === "operator retry") {
      await withJobRead("report-owner", usage, read, { operatorRetry: true });
    } else await read();
    return c.text("ok");
  });
  expect((await app.request("/")).status).toBe(200);

  expect(edge.insertLostUsage).toHaveBeenCalledOnce();
  const [userId, row] = edge.insertLostUsage.mock.calls[0]!;
  expect(userId).toBe(owner);
  const expected = stepUsage(usage.extract.model);
  addUnrecordedCall(expected, edge.create.mock.calls[0]![0]);
  expect(row).toMatchObject({ estimate: true, usage: { narrative: expected } });
  expect(edge.deleteUsageEstimate).toHaveBeenCalledExactlyOnceWith(row.id);
});

test.each(["insert", "delete"])("a failed estimate %s preserves the result", async (step) => {
  vi.useFakeTimers();
  const warn = vi.spyOn(log, "warn").mockImplementation(() => {});
  const error = vi.spyOn(log, "error").mockImplementation(() => {});
  onTestFinished(() => {
    vi.useRealTimers();
    warn.mockRestore();
    error.mockRestore();
  });
  const failure = step === "insert" ? edge.insertLostUsage : edge.deleteUsageEstimate;
  const params = ["private-owner", panel.text];
  const offline = Object.assign(new Error("Offline\nparams: " + params.join()), { params });
  failure.mockRejectedValue(offline);
  edge.listUserJobsLastDay.mockResolvedValue([]);
  edge.create.mockResolvedValue(recordResponse);
  const usage = reportUsage();
  const read = () => callTool(recordTool, "Use record.", [panel], usage.extract);
  const result = withJobRead("private-owner", usage, read);
  await vi.advanceTimersByTimeAsync(999);
  if (step === "delete") expect(failure).toHaveBeenCalledOnce();
  await vi.runAllTimersAsync();
  await expect(result).resolves.toEqual({ ok: true });
  expect(edge.create).toHaveBeenCalledOnce();
  expect(failure).toHaveBeenCalled();
  if (step === "delete") {
    const id = edge.insertLostUsage.mock.calls[0]![1].id;
    expect(failure.mock.calls).toEqual([[id], [id]]);
  }
  if (step === "insert") {
    expect(warn).toHaveBeenCalledOnce();
    expect(error).not.toHaveBeenCalled();
  }
  const logs = [...warn.mock.calls, ...error.mock.calls];
  expect(logs.length).toBeGreaterThan(0);
  expect(JSON.stringify(logs)).not.toMatch(/private-owner|Test panel/);
});

test("the extraction allowance matches the request with a header, text and a scan", async () => {
  const pages = [
    { text: "Test panel", header: Buffer.from("header") },
    { mime: "image/jpeg", image: Buffer.from("scan") },
  ];
  const usage = reportUsage().extract;
  const input = { panels: [{ name: null, rows: [["Sample A", 65, "ng/mL", null, 1]] }] };
  edge.create.mockResolvedValueOnce({
    content: [{ type: "tool_use", name: "record_extraction", input }],
    usage: { input_tokens: 10, output_tokens: 5 },
  });
  const planned = extractionAllowance(pages, usage);
  await extractReport(pages, usage);
  const expected = stepUsage(usage.model);
  addUnrecordedCall(expected, edge.create.mock.calls[0]![0]);
  expect(planned).toEqual(expected);
});

test("a small printed range prevents a move to the absolute neutrophil count", () => {
  const row = { rawName: "Neutrophils", value: 4, unit: "/cu.mm", pageIndex: 0 };
  const aliases = markerAliases([
    { ...row, referenceLow: 2, referenceHigh: 7 },
    { ...row, value: 4000, referenceLow: 2000, referenceHigh: 7000 },
  ]);
  expect(aliases.byAlias).toEqual(["neutrophils_pct", "neutrophils_abs"]);
});

test("neutrophil percentages and counts get separate keys without Claude", () => {
  const aliases = markerAliases([
    { rawName: "Neutrophils", value: 60, unit: "%", pageIndex: 0 },
    { rawName: "Neutrophils", value: 4.2, unit: "10^3/uL", pageIndex: 0 },
    { rawName: "Neutrophil count", value: 60, unit: "%", pageIndex: 0 },
    { rawName: "Neutrophils", value: 2500, unit: "cells/cumm", panel: "CSF", pageIndex: 0 },
  ]);
  expect(aliases).toEqual({
    byAlias: ["neutrophils_pct", "neutrophils_abs", "neutrophils_pct", "neutrophils_pct"],
    needsMapping: false,
  });
  expect(edge.create).not.toHaveBeenCalled();
});

test("mapping rejects suggested keys that conflict with the printed timing", async () => {
  const mappings = [
    { index: 0, markerKey: "insulin_fasting" },
    { index: 1, markerKey: "cortisol" },
  ];
  edge.create.mockResolvedValueOnce({
    content: [{ type: "tool_use", name: "map_markers", input: { mappings } }],
    usage: { input_tokens: 10, output_tokens: 5 },
  });
  const result = await mapMarkers(
    [
      { rawName: "Insulin (PP)", value: 45, unit: "µIU/mL", pageIndex: 0 },
      { rawName: "Cortisol (PM)", value: 8, unit: "µg/dL", pageIndex: 0 },
    ],
    reportUsage().map,
  );
  expect(result).toEqual([
    { markerKey: null, suggested: false },
    { markerKey: null, suggested: false },
  ]);
});

test("the mapping allowance includes the catalog and tool without the test list", async () => {
  const usage = reportUsage().map;
  edge.create.mockResolvedValueOnce({
    content: [{ type: "tool_use", name: "map_markers", input: { mappings: [] } }],
    usage: { input_tokens: 10, output_tokens: 5 },
  });
  const planned = mappingAllowance(usage);
  await mapMarkers([{ rawName: "Sample A", value: 65, pageIndex: 0 }], usage);
  const expected = stepUsage(usage.model);
  addUnrecordedCall(expected, { ...edge.create.mock.calls[0]![0], messages: [] });
  expect(planned).toEqual(expected);
});

test("a job includes images and the output allowance in its daily limit", async () => {
  edge.listUserJobsLastDay.mockResolvedValue([
    { usage: null, inputTokens: 0, outputTokens: 183_000 },
  ]);
  edge.create.mockResolvedValue({ content: [], usage: { input_tokens: 10, output_tokens: 0 } });
  const usage = reportUsage();
  usage.extract = stepUsage("claude-sonnet-5-5");
  const image: Anthropic.ImageBlockParam = {
    type: "image",
    source: { type: "base64", media_type: "image/jpeg", data: "AAAA" },
  };
  const read = () => callTool(recordTool, "Use record.", [image, image], usage.extract);

  await expect(withJobRead("owner", usage, read)).rejects.toStrictEqual(
    new ReadStoppedError("daily_limit"),
  );
  expect(edge.insertLostUsage).not.toHaveBeenCalled();
  expect(edge.create).not.toHaveBeenCalled();
});

test("a corrected extraction must fit the remaining daily allowance", async () => {
  edge.listUserJobsLastDay.mockResolvedValue([
    { usage: null, inputTokens: 0, outputTokens: 180_000 },
  ]);
  edge.create.mockResolvedValue({ content: [], usage: { input_tokens: 100, output_tokens: 5000 } });
  const usage = reportUsage();
  usage.extract = stepUsage("claude-sonnet-5-5");
  const read = () => extractReport([{ text: "Test panel" }], usage.extract);

  await expect(withJobRead("owner", usage, read)).rejects.toStrictEqual(
    new ReadStoppedError("daily_limit"),
  );
  expect(edge.create).toHaveBeenCalledTimes(1);
});

test("a job accepts a 100,000-token allowance that fits both limits", async () => {
  edge.listUserJobsLastDay.mockResolvedValue([]);
  const planned = {
    ...stepUsage("claude-sonnet-5-5"),
    unrecordedCalls: 1,
    unrecordedInputTokens: 100_000,
    unrecordedOutputTokens: 16_000,
  };
  const read = () => jobCostLimit(() => [planned]);

  await expect(withJobRead("owner", reportUsage(), read)).resolves.toBeUndefined();
});

test("callTool skips Anthropic when the daily cost read fails", async () => {
  vi.useFakeTimers();
  onTestFinished(() => {
    vi.useRealTimers();
  });
  const error = new Error("Offline");
  edge.listUserJobsLastDay.mockRejectedValue(error);
  const usage = reportUsage();
  const read = () => callTool(recordTool, "Use record.", [panel], usage.extract);

  const failed = expect(withJobRead("owner", usage, read)).rejects.toBe(error);
  await vi.runAllTimersAsync();
  await failed;
  expect(edge.create).not.toHaveBeenCalled();
});

test.each([
  { kind: "timeout", error: new Anthropic.APIConnectionTimeoutError(), billed: true },
  { kind: "reset", error: connectionError("ECONNRESET", "read"), billed: true },
  { kind: "refusal", error: connectionError("ECONNREFUSED", "connect"), billed: false },
  {
    kind: "rate limit",
    error: new Anthropic.RateLimitError(429, {}, "Too many requests", new Headers()),
    billed: false,
  },
])(
  "callTool rethrows a $kind and marks the step only if billing is possible",
  async ({ error, billed }) => {
    const usage = stepUsage("claude-haiku-5-5");
    edge.create.mockRejectedValue(error);

    for (const count of [1, 2]) {
      const call = callTool(recordTool, "Use record.", [panel], usage);

      await expect(call).rejects.toBe(error);
      const expected = stepUsage(usage.model);
      if (billed) {
        expected.unrecordedCalls = count;
        expected.unrecordedInputTokens = textTokens * count;
        expected.unrecordedCacheWriteTokens = cacheWriteTokens * count;
        expected.unrecordedOutputTokens = 16_000 * count;
      }
      expect(usage).toStrictEqual(expected);
    }
  },
);

test("a timeout leaves only its recorded cost for later calls in the same job", async () => {
  edge.listUserJobsLastDay.mockResolvedValue([
    { usage: null, inputTokens: 0, outputTokens: 167_000 },
  ]);
  const timeout = new Anthropic.APIConnectionTimeoutError();
  edge.create.mockRejectedValueOnce(timeout).mockResolvedValue({
    content: [{ type: "tool_use", name: "record", input: { ok: true } }],
    usage: { input_tokens: 10, output_tokens: 1500 },
  });
  const usage = reportUsage();
  usage.extract = stepUsage("claude-sonnet-5-5");
  const read = () => callTool(recordTool, "Use record.", [panel], usage.extract);

  await withJobRead("owner", usage, async () => {
    await expect(read()).rejects.toBe(timeout);
    await expect(read()).resolves.toEqual({ ok: true });
    await expect(read()).rejects.toStrictEqual(new ReadStoppedError("daily_limit"));
  });
  expect(edge.create).toHaveBeenCalledTimes(2);
  expect(usage.extract.unrecordedCalls).toBe(1);
});

test("callTool waits for the timeout allowance to be saved and skips the save on a 429", async () => {
  const usage = reportUsage();
  const timeout = new Anthropic.APIConnectionTimeoutError();
  const limited = new Anthropic.RateLimitError(429, {}, "Too many requests", new Headers());
  edge.create.mockRejectedValueOnce(timeout).mockRejectedValueOnce(limited);
  let saved: typeof usage.extract | undefined;
  const saveUsage = vi.fn(async () => {
    const snapshot = structuredClone(usage.extract);
    await setImmediate();
    saved = snapshot;
  });
  const read = () => callTool(recordTool, "Use record.", [panel], usage.extract);
  const options = { operatorRetry: true, saveUsage };

  await expect(withJobRead("owner", usage, read, options)).rejects.toBe(timeout);
  expect(saveUsage).toHaveBeenCalledTimes(1);
  expect(saved).toMatchObject({
    unrecordedCalls: 1,
    unrecordedInputTokens: textTokens,
    unrecordedOutputTokens: 16_000,
  });

  await expect(withJobRead("owner", usage, read, options)).rejects.toBe(limited);
  expect(saveUsage).toHaveBeenCalledTimes(1);
});

const largeImage: Anthropic.ImageBlockParam = {
  type: "image",
  source: { type: "base64", media_type: "image/jpeg", data: "AAAA".repeat(100_000) },
};

test.each([
  { kind: "a large image", block: largeImage, input: textTokens + 4_800 },
  {
    kind: "oversized text",
    block: { type: "text" as const, text: "x".repeat(400_000) },
    input: 181_852,
  },
  {
    kind: "a tool result",
    block: { type: "tool_result" as const, tool_use_id: "tool_1", content: "ok" },
    input: 100_000 + textTokens,
  },
])("callTool adds a separate allowance for each timeout with $kind", async ({ block, input }) => {
  const usage = { ...stepUsage("claude-haiku-5-5"), inputTokens: 50, outputTokens: 10 };
  const before = { ...usage };
  const error = new Anthropic.APIConnectionTimeoutError();
  edge.create.mockRejectedValue(error);

  for (const count of [1, 2]) {
    const call = callTool(recordTool, "Use record.", [panel, block], usage);

    await expect(call).rejects.toBe(error);
    expect(usage).toStrictEqual({
      ...before,
      unrecordedCalls: count,
      unrecordedInputTokens: input * count,
      unrecordedCacheWriteTokens: cacheWriteTokens * count,
      unrecordedOutputTokens: 16_000 * count,
      ...(block.type === "image"
        ? {}
        : {
            longInputTokens: input * count,
            longUnrecordedCacheWriteTokens: cacheWriteTokens * count,
            longOutputTokens: 16_000 * count,
          }),
    });
  }
});

test("two missing extraction calls give a 422 after one request to correct the report", async () => {
  edge.create.mockResolvedValue({ content: [], usage: { input_tokens: 10, output_tokens: 0 } });

  await expect(extractReport([{ text: "Test panel" }], stepUsage("stub"))).rejects.toMatchObject({
    status: 422,
    message: "We could not read the values in this report. Upload clearer photos or a PDF.",
  });
  expect(edge.create).toHaveBeenCalledTimes(2);
  const retry = edge.create.mock.calls[1]![0] as { messages: { content: { text: string }[] }[] };
  expect(retry.messages[0]?.content.at(-1)?.text).toBe(
    "Record every test result printed in this report with the record_extraction tool.\n\n" +
      "Your previous record_extraction call failed validation:\n" +
      "No record_extraction call was made.\nCall it again with every test, corrected.",
  );
});

test.each([
  ["13 - 17", { referenceLow: 13, referenceHigh: 17 }],
  ["4,000 - 11,000", { referenceLow: 4000, referenceHigh: 11000 }],
  ["Normal:- 0.3-4.5", { referenceLow: 0.3, referenceHigh: 4.5 }],
  ["> 90", { referenceLow: 90 }],
  ["< 200", { referenceHigh: 200 }],
  ["</= 5.6", { referenceHigh: 5.6 }],
  ["Up to 40", { referenceHigh: 40 }],
  ["Desirable : < 200, Borderline high: 200 - 239, Undesirable : > 240", {}],
  ["Absent", {}],
  [null, {}],
])("the printed range %j gives %j", (range, bounds) => {
  expect(printedRange(range)).toEqual(bounds);
});

test.each([
  ["24 Y 8 M 21 D /M", { ageYears: 24, ageMonths: 8, ageDays: 21 }],
  ["25 Yrs 5 Month 11 Days", { ageYears: 25, ageMonths: 5, ageDays: 11 }],
  ["47 Y /F", { ageYears: 47 }],
  ["38/M", { ageYears: 38 }],
  [52, { ageYears: 52 }],
  ["8 Months", { ageYears: 0, ageMonths: 8 }],
  ["Not given", undefined],
  [undefined, undefined],
])("the printed age %j gives %j", (age, parts) => {
  expect(printedAge(age)).toEqual(parts);
});

test("a PDF keeps page order and its header with at most four concurrent renders", async () => {
  const texts = ["Lab", null, null, null, null, "Notes", null, null, null, null, null];
  let active = 0;
  let peak = 0;
  const render = async (index: number) => {
    active++;
    peak = Math.max(peak, active);
    await setImmediate();
    if (index === 1) await setImmediate();
    active--;
    return Buffer.from([index]);
  };
  const pages = vi.spyOn(poppler, "pdfPageTexts").mockResolvedValue(texts);
  const header = vi.spyOn(poppler, "renderPdfHeader").mockImplementation(() => render(0));
  const page = vi.spyOn(poppler, "renderPdfPage").mockImplementation((_, index) => render(index));
  onTestFinished(() => {
    pages.mockRestore();
    header.mockRestore();
    page.mockRestore();
  });

  const result = await readPages({ mime: "application/pdf", data: Buffer.from("%PDF-1.7") });

  expect(result).toEqual(
    texts.map((text, index) => {
      if (index === 0) return { text, header: Buffer.from([0]) };
      if (text !== null) return { text };
      return { mime: "image/jpeg", image: Buffer.from([index]) };
    }),
  );
  expect(peak).toBeLessThanOrEqual(4);
});

test("a PDF page with text goes to Claude as text, a page without text as an image, and tuples come back as markers with plain numbers parsed", async () => {
  edge.create.mockResolvedValueOnce({
    content: [
      {
        type: "tool_use",
        id: "toolu_1",
        name: "record_extraction",
        input: {
          labName: "Sunrise Diagnostics",
          collectedAt: "2024-03-10",
          panels: [
            { name: "Complete Blood Count", rows: [["Haemoglobin", 13.5, "g/dL", "13 - 17", 1]] },
            {
              name: null,
              rows: [
                ["Peripheral Smear RBC", "Normocytic", null, null, 2],
                ["ESR", "03", "mm/hr", "0 - 20", 2],
              ],
            },
          ],
        },
      },
    ],
    stop_reason: "tool_use",
    usage: { input_tokens: 900, output_tokens: 60 },
  });
  const data = await readFile(new URL("../../../fixtures/two-pages.pdf", import.meta.url));

  const report = await extractReport(
    await readPages({ mime: "application/pdf", data }),
    stepUsage("claude-haiku-5-5"),
  );

  const request = edge.create.mock.calls[0]?.[0] as {
    messages: { content: { type: string; text?: string }[] }[];
  };
  const content = request.messages[0]?.content ?? [];
  expect(content.map((block) => block.type)).toEqual([
    "text",
    "image",
    "text",
    "text",
    "image",
    "text",
  ]);
  expect(content[0]?.text).toBe("The top of page 1 as an image, for the letterhead:");
  expect(content[2]?.text).toMatch(
    /^<page 1>\nComplete Blood Count\nHaemoglobin +13\.5 +g\/dL +13 - 17/,
  );
  expect(content[3]?.text).toBe("Page 2 is an image:");
  expect(report).toMatchObject({
    lab: { name: "Sunrise Diagnostics" },
    markers: [
      {
        rawName: "Haemoglobin",
        panel: "Complete Blood Count",
        value: 13.5,
        unit: "g/dL",
        referenceText: "13 - 17",
        referenceLow: 13,
        referenceHigh: 17,
        pageIndex: 0,
      },
      { rawName: "Peripheral Smear RBC", value: "Normocytic", pageIndex: 1 },
      { rawName: "ESR", value: 3, referenceLow: 0, referenceHigh: 20 },
    ],
  });
  expect(report.markers[1]?.panel).toBeUndefined();
});

test("invalid page numbers keep the extracted values outside the supplied pages", async () => {
  const pages = [{ text: "First" }, { text: "Second" }];
  const rows = [0, -2, 3].map((page) => ["Ferritin", 65, "ng/mL", null, page]);
  const report = await extractReport(pages, reportUsage().extract, async () => ({
    panels: [{ name: null, rows }],
  }));
  expect(report.markers).toHaveLength(3);
  for (const marker of report.markers) {
    expect(marker.value).toBe(65);
    expect(pages[marker.pageIndex]).toBeUndefined();
  }
});

test("a row with the wrong number of items is sent back for a retry", async () => {
  const call = (rows: unknown[]) => ({
    content: [
      {
        type: "tool_use",
        id: "toolu_1",
        name: "record_extraction",
        input: { panels: [{ name: "CBC", rows }] },
      },
    ],
    stop_reason: "tool_use",
    usage: { input_tokens: 10, output_tokens: 10 },
  });
  edge.create
    .mockResolvedValueOnce(call([["Haemoglobin", 13.5, "g/dL", null, null, 1]]))
    .mockResolvedValueOnce(call([["Haemoglobin", 13.5, "g/dL", null, 1]]));

  const report = await extractReport(
    [{ mime: "image/jpeg", image: Buffer.from("jpeg") }],
    stepUsage("claude-haiku-5-5"),
  );

  const retry = edge.create.mock.calls[1]?.[0] as { messages: { content: { text?: string }[] }[] };
  expect(retry.messages[0]?.content.at(-1)?.text).toContain("failed validation");
  expect(report.markers[0]?.panel).toBe("CBC");
});

const labA = [
  "Patient ID           : 290325008                                                           Registration Time     : 01-Feb-2025 09:00 AM",
  "Patient Name         : Mr. Arjun Mehta                                                      Collection Time       : 01-Feb-2025 09:00 AM",
  "Ref. By Doctor       : CARE PLUS                                                         Sample No             *290325008*",
  "                                                Care Plus (Acme Insure - Package 5)",
  "  Test Name                                            Result                    Unit                   Bio.Ref.Range",
].join("\n");
test("a doctor read as the lab name is not stored", async () => {
  edge.create.mockResolvedValueOnce({
    content: [
      {
        type: "tool_use",
        id: "toolu_1",
        name: "record_extraction",
        input: {
          labName: "Dr.Kiran Joshi",
          referredBy: "CARE PLUS",
          panels: [{ name: "CBC", rows: [["Hemoglobin", 15.2, "gm/dl", "13.0-17.0", 1]] }],
        },
      },
    ],
    stop_reason: "tool_use",
    usage: { input_tokens: 10, output_tokens: 10 },
  });

  const report = await extractReport([{ text: labA }], stepUsage("claude-haiku-5-5"));

  expect(report.lab).toBeUndefined();
});

test.each([
  ["> OR = 46", { referenceLow: 46 }],
  ["< OR = 5.7", { referenceHigh: 5.7 }],
  ["<5.7 % of total Hgb", { referenceHigh: 5.7 }],
  ["4,5 - 5,9", { referenceLow: 4.5, referenceHigh: 5.9 }],
  ["1,50,000 - 4,50,000", { referenceLow: 150000, referenceHigh: 450000 }],
  ["0,270 - 4,200", { referenceLow: 0.27, referenceHigh: 4.2 }],
  ["150,000 - 450,000", { referenceLow: 150000, referenceHigh: 450000 }],
  ["Female: 12.0 - 15.5, Male: 13.5 - 17.5", {}],
])("the international range %j gives %j", (range, bounds) => {
  expect(printedRange(range)).toEqual(bounds);
});

test.each([
  ["> OR = 60 mL/min/1.73m2", { referenceLow: 60 }],
  ["> OR = 50 mg/dL", { referenceLow: 50 }],
  ["<5.7 % of total Hgb", { referenceHigh: 5.7 }],
  ["<100 mg/dL (calc)", { referenceHigh: 100 }],
  ["65-99 mg/dL", { referenceLow: 65, referenceHigh: 99 }],
  ["0.40-4.50 mIU/L", { referenceLow: 0.4, referenceHigh: 4.5 }],
  ["< OR = 5.6 %", { referenceHigh: 5.6 }],
  [">=60 mL/min/1.73m²", { referenceLow: 60 }],
  ["<= 200", { referenceHigh: 200 }],
  ["4.0-11.0 x10^3/uL", { referenceLow: 4, referenceHigh: 11 }],
])("the US fixture range %j gives %j past the numbers in its unit", (range, bounds) => {
  expect(printedRange(range)).toEqual(bounds);
});

test.each([
  ["115 H", 115],
  ["88 L", 88],
  ["5.2 *", 5.2],
  ["140 A", 140],
  ["6.1 ↑", 6.1],
  ["7,2 HH", 7.2],
  ["4,5", 4.5],
  ["7,500", 7500],
  ["0,350", 0.35],
  ["0,125 H", 0.125],
  ["102.10", 102.1],
  [92, 92],
  ["Negative", "Negative"],
  ["<5", "<5"],
  ["H", "H"],
  ["Reactive A", "Reactive A"],
  ["5 N", "5 N"],
  ["5 Normal", "5 Normal"],
  ["5 -", "5 -"],
])("the printed value %j gives %j", (value, parsed) => {
  expect(printedValue(value)).toBe(parsed);
});

test("dates the report cannot order are marked ambiguous, and the prompt asks for no unit conversion", async () => {
  edge.create.mockResolvedValueOnce({
    content: [
      {
        type: "tool_use",
        id: "toolu_1",
        name: "record_extraction",
        input: {
          collectedAt: "2025-03-04",
          dateAmbiguous: true,
          panels: [{ name: "Chemistry", rows: [["GLUCOSE", "115 H", "mg/dL", "65-99", 1]] }],
        },
      },
    ],
    stop_reason: "tool_use",
    usage: { input_tokens: 10, output_tokens: 10 },
  });

  const report = await extractReport(
    [{ text: "GLUCOSE  115 H  65-99 mg/dL" }],
    stepUsage("claude-haiku-5-5"),
  );

  const request = edge.create.mock.calls[0]?.[0] as { system: { text: string }[] };
  const system = request.system[0]?.text ?? "";
  expect(system).toContain("exactly 6 items: [name, value, unit, range, page, flag]");
  expect(system).toContain("Never convert a unit.");
  expect(system).toContain("Antériorités");
  expect(system).toContain("DD.MM.YYYY");
  expect(system).toContain("Blutbild");
  expect(report).toMatchObject({
    collectedAt: "2025-03-04",
    dateAmbiguous: true,
    markers: [{ rawName: "GLUCOSE", value: 115, unit: "mg/dL" }],
  });
});

test.each([
  ["high", ["H", "HH", "High", "↑", "↑↑", "⬆"]],
  ["low", ["L", "LL", "Low", "↓", "↓↓", "⬇"]],
  ["abnormal", ["*", "A", "C", "!", "Abnormal", "Critical", "?"]],
  ["abnormal", [true, 0, 1]],
  ["abnormal", ["−"]],
  [undefined, ["-", "–", "—"]],
  [undefined, ["", " ", "N", "(n)", "Normal", "NORMAL.", null, false]],
  [undefined, ["WNL", "null", "None", "N/A", "na", "in range", "Within Range"]],
] as const)("the sixth item gives flag %s for %j", async (flag, marks) => {
  const rows = marks.map((mark) => ["Test", 115, null, null, 1, mark]);
  const report = await extractReport([{ text: "Test" }], reportUsage().extract, async () => ({
    panels: [{ name: null, rows }],
  }));
  expect(report.markers.map((marker) => marker.flag)).toEqual(marks.map(() => flag));
});

test.each([
  [
    ["-", null, "—"],
    [undefined, undefined, undefined],
  ],
  [
    ["-", "H", "L", " — "],
    [undefined, "high", "low", undefined],
  ],
  [
    [null, "-"],
    [undefined, "abnormal"],
  ],
  [
    ["H", "", " – "],
    ["high", undefined, "abnormal"],
  ],
  [
    ["N", "—"],
    [undefined, "abnormal"],
  ],
  [
    ["Normal", "-"],
    [undefined, "abnormal"],
  ],
] as const)(
  "each page uses flags %j to distinguish dash placeholders from warnings",
  async (flags, expected) => {
    const panels = flags.map((flag) => ({
      name: null,
      rows: [["Test", 90, null, "70-99", 1, flag]],
    }));
    const report = await extractReport([{ text: "Test" }], reportUsage().extract, async () => ({
      panels,
    }));
    expect(report.markers.map((marker) => marker.flag)).toEqual(expected);
  },
);

test("inline flags neither count as blank flags nor lose their direction to a dash", async () => {
  const rows = [
    ["Test", "115 H", null, null, 1, null],
    ["Test", 90, null, null, 1, "-"],
    ["Test", "115 H", null, null, 2, "-"],
    ["Test", 90, null, null, 2, "N"],
  ];
  const report = await extractReport(
    [{ text: "Test" }, { text: "Test" }],
    reportUsage().extract,
    async () => ({ panels: [{ name: null, rows }] }),
  );
  expect(report.markers.map(({ flag }) => flag)).toEqual(["high", undefined, "high", undefined]);
});

test("a blank flag on one page cannot turn another page's dashes into warnings", async () => {
  const rows = [
    ["Test", 90, null, "70-99", 1, "-"],
    ["Test", 90, null, "70-99", 1, null],
    ["Test", 90, null, "70-99", 2, "-"],
  ];
  const report = await extractReport(
    [{ text: "Test" }, { text: "Test" }],
    reportUsage().extract,
    async () => ({ panels: [{ name: null, rows }] }),
  );
  expect(report.markers.map((marker) => marker.flag)).toEqual(["abnormal", undefined, undefined]);
});

test("a five-item row gives no evidence about dash flags", async () => {
  const rows = [
    ["Test", 90, null, "70-99", 1],
    ["Test", 91, null, "70-99", 1, "-"],
  ];
  const report = await extractReport([{ text: "Test" }], reportUsage().extract, async () => ({
    panels: [{ name: null, rows }],
  }));
  expect(report.markers.map(({ flag }) => flag)).toEqual([undefined, undefined]);
});

test("dashes in values and ranges stay separate from page flags", async () => {
  const rows = [
    ["Test", "-", null, "—", 1, null],
    ["Test", 90, null, "70-99", 1, " - "],
  ];
  const report = await extractReport([{ text: "Test" }], reportUsage().extract, async () => ({
    panels: [{ name: null, rows }],
  }));
  expect(report.markers).toMatchObject([
    { value: "-", referenceText: "—", flag: undefined },
    { value: 90, referenceText: "70-99", flag: "abnormal" },
  ]);
});

test("old rows and conflicting flags keep the number and warning", async () => {
  const rows = [
    ["Test", 90, null, null, 1],
    ["Test", "88 L", null, null, 1],
    ["Test", "115 H", null, null, 1, null],
    ["Test", "5.2 *", null, null, 1, null],
    ["Test", "7,2 HH", null, null, 1, "Normal"],
    ["Test", "88 L", null, null, 1, "H"],
  ];
  const report = await extractReport([{ text: "Test" }], reportUsage().extract, async () => ({
    panels: [{ name: null, rows }],
  }));
  expect(report.markers.map(({ value, flag }) => [value, flag])).toEqual([
    [90, undefined],
    [88, "low"],
    [115, "high"],
    [5.2, "abnormal"],
    [7.2, "high"],
    [88, "high"],
  ]);
});

test.each([
  ["high", ["90 High", "6.8 h", "6.8 (H)", "H 6.8", "High 5", "[hh] 6.8"]],
  ["high", ["↑ Negative", "Negative (⬆)"]],
  ["low", ["90 Low", "6.8 l", "6.8 [LL]", "(Low) 6,8", "Negative ↓", "[⇓] Negative"]],
  [
    "abnormal",
    ["Negative *", "(!) Negative", "Negative [!]", "*Negative", "5 Critical", "Abnormal 5"],
  ],
  ["high", ["Negative H", "Negative hh", "Negative(High)"]],
  ["low", ["Positive (L)", "Positive LL", "Positive [low]"]],
  ["abnormal", ["Negative Abnormal", "Positive (critical)"]],
  [undefined, ["Reactive A", "A", "Low", "High sensitivity", "5 Normal", "5 -"]],
  [undefined, ["Nothing abnormal", "Not high", "No abnormal", "Not critical", "non critical"]],
] as const)("an inline mark gives flag %s without changing %j", async (flag, values) => {
  const rows = values.map((value) => ["Test", value, null, null, 1, null]);
  const report = await extractReport([{ text: "Test" }], reportUsage().extract, async () => ({
    panels: [{ name: null, rows }],
  }));
  expect(report.markers.map(({ value, flag }) => [value, flag])).toEqual(
    values.map((value) => [value, flag]),
  );
});

test("a printed hemoglobin suggestion yields to another suggested g/dL row", async () => {
  const mappings = [0, 1].map((index) => ({ index, markerKey: "hemoglobin" }));
  edge.create.mockResolvedValueOnce({
    content: [{ type: "tool_use", name: "map_markers", input: { mappings } }],
    usage: { input_tokens: 10, output_tokens: 5 },
  });
  expect(
    await mapMarkers(
      [
        { rawName: "Hb estimation", value: 14, unit: "gm%", pageIndex: 0 },
        { rawName: "Sample B", value: 8, unit: "g/dL", pageIndex: 0 },
      ],
      reportUsage().map,
    ),
  ).toEqual([
    { markerKey: null, suggested: false },
    { markerKey: "hemoglobin", suggested: true },
  ]);
});

test.each([
  ["hemoglobin", "gm%", true],
  ["hemoglobin", "mm/h", false],
  ["esr", "mm/h", true],
] as const)("suggested %s accepts %s only if it matches", async (key, unit, accepted) => {
  const mappings = [{ index: 0, markerKey: key }];
  edge.create.mockResolvedValueOnce({
    content: [{ type: "tool_use", name: "map_markers", input: { mappings } }],
    usage: { input_tokens: 10, output_tokens: 5 },
  });
  const row = { rawName: "Sample A", unit, value: 12, pageIndex: 0 };
  expect(await mapMarkers([row], reportUsage().map)).toEqual([
    { markerKey: accepted ? key : null, suggested: accepted },
  ]);
});

test.each([
  { rawName: "Pleural Fluid Hemoglobin", value: 1 },
  { rawName: "Sample A", panel: "CSF", value: 1 },
  { rawName: "Sample A", panel: "Pleural Fluid", value: "<1" },
])("a printed unit cannot validate a fluid sample %j", async (sample) => {
  const mappings = [{ index: 0, markerKey: "hemoglobin" }];
  edge.create.mockResolvedValueOnce({
    content: [{ type: "tool_use", name: "map_markers", input: { mappings } }],
    usage: { input_tokens: 10, output_tokens: 5 },
  });
  const row = { ...sample, unit: "gm%", pageIndex: 0 };
  expect(await mapMarkers([row], reportUsage().map)).toEqual([
    { markerKey: null, suggested: false },
  ]);
});
