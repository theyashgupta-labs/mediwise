import Anthropic from "@anthropic-ai/sdk";
import { readFile } from "node:fs/promises";
import { setImmediate } from "node:timers/promises";
import { beforeEach, expect, onTestFinished, test, vi } from "vitest";
import { ReadStoppedError } from "../../common/errors.js";
import * as poppler from "../../lib/poppler.js";
import {
  callTool,
  extractionAllowance,
  extractReport,
  jobCostLimit,
  mapMarkers,
  mappingAllowance,
  printedAge,
  printedRange,
  printedValue,
  readPages,
  withJobRead,
} from "./extraction.service.js";
import { addUnrecordedCall, reportUsage, stepUsage } from "./extraction.usage.js";

const edge = vi.hoisted(() => ({ create: vi.fn(), listUserJobsLastDay: vi.fn() }));

vi.mock("../spend/spend.repo.js", () => ({
  listUserJobsLastDay: edge.listUserJobsLastDay,
  listUserJobsLast30Days: async () => [],
  listUserQuestionsLast30Days: async () => [],
}));

vi.mock("../../lib/anthropic.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../lib/anthropic.js")>()),
  anthropic: { messages: { create: edge.create } },
}));

beforeEach(() => {
  edge.create.mockReset();
  edge.listUserJobsLastDay.mockReset();
});

function connectionError(code: string, syscall: string) {
  const cause = Object.assign(new Error(code), { code, syscall });
  return new Anthropic.APIConnectionError({ cause: new TypeError("fetch failed", { cause }) });
}

const recordTool: Anthropic.Tool = { name: "record", input_schema: { type: "object" } };
const panel: Anthropic.TextBlockParam = { type: "text", text: "Test panel!" };
const textTokens = 34;
const cacheWriteTokens = 29;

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
