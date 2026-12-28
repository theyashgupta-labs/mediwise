import { expect, test, vi } from "vitest";
import {
  addUnrecordedCall,
  callTool,
  reportUsage,
  stepUsage,
  type StepUsage,
  usageDifference,
  usageTotals,
} from "../extraction/index.js";
import { claudeCostCents, stepCostCents } from "./spend.cost.js";

const none = { inputTokens: 0, cachedInputTokens: 0, cacheWriteTokens: 0, outputTokens: 0 };
const million = 1_000_000;

test("a findings failure changes neither token accounting nor spend", () => {
  const usage = reportUsage();
  usage.findings.outputTokens = 500;
  const before = structuredClone(usage);
  const job = { usage, ...usageTotals(usage) };
  const cost = claudeCostCents(job);
  Object.assign(usage.findings, { failed: 1 });

  expect(usageDifference(usage, before)).toStrictEqual(reportUsage());
  expect(usageTotals(usage)).toEqual({ inputTokens: 0, outputTokens: 500 });
  expect(claudeCostCents(job)).toBe(cost);
});

test("a Haiku 5.5 cache read costs 0.1 times input, 1 cent per million tokens", () => {
  expect(stepCostCents({ ...none, model: "claude-haiku-5-5", cachedInputTokens: million })).toBe(1);
});

test("a Sonnet 5.5 cache read costs 0.05 times input, 10 cents per million tokens", () => {
  expect(stepCostCents({ ...none, model: "claude-sonnet-5-5", cachedInputTokens: million })).toBe(
    10,
  );
});

test("a cache write costs 1.25 times input", () => {
  expect(stepCostCents({ ...none, model: "claude-haiku-5-5", cacheWriteTokens: million })).toBe(
    12.5,
  );
});

test("input and output use the list price per million tokens", () => {
  expect(
    stepCostCents({
      ...none,
      model: "claude-sonnet-5-5",
      inputTokens: million,
      outputTokens: million,
    }),
  ).toBe(1200);
});

test("an unknown model never costs less than Sonnet 5.5 for the same tokens", () => {
  const tokens = {
    inputTokens: 1000,
    cachedInputTokens: million,
    cacheWriteTokens: 500,
    outputTokens: 300,
  };
  const unknown = stepCostCents({ ...tokens, model: "claude-unknown" });
  expect(unknown).toBeGreaterThanOrEqual(stepCostCents({ ...tokens, model: "claude-sonnet-5-5" }));
  expect(stepCostCents({ ...none, model: "claude-unknown", cachedInputTokens: million })).toBe(20);
});

test.each([
  { model: "claude-haiku-5-5", allowance: 1.7, recorded: 10 },
  { model: "claude-sonnet-5-5", allowance: 34, recorded: 200 },
  { model: "claude-unknown", allowance: 34, recorded: 200 },
])("$model prices the stored allowance once", ({ model, allowance, recorded }) => {
  const legacy = { ...none, model, inputTokens: million };
  const countOnly = { ...legacy, unrecordedCalls: 2 };
  const step = { ...countOnly, unrecordedInputTokens: 10_000, unrecordedOutputTokens: 32_000 };

  expect(stepCostCents(legacy)).toBe(recorded);
  expect(stepCostCents(countOnly)).toBe(recorded);
  expect(stepCostCents(step)).toBeCloseTo(recorded + allowance, 8);
});

const create = vi.hoisted(() => vi.fn());
vi.mock("../../lib/anthropic.js", () => ({
  anthropic: { messages: { create } },
  isClaudeConnectionError: () => false,
}));
vi.mock("./spend.repo.js", () => ({
  insertLostUsage: vi.fn(),
  deleteUsageEstimate: vi.fn(),
}));

const haiku = "claude-haiku-5-5";

async function measure(step: StepUsage, input: number, output = 0, read = 0, write = 0) {
  create.mockResolvedValueOnce({
    usage: {
      input_tokens: input,
      output_tokens: output,
      cache_read_input_tokens: read,
      cache_creation_input_tokens: write,
    },
    content: [],
  });
  await callTool(
    { name: "record", input_schema: { type: "object" } },
    "Record.",
    [{ type: "text", text: "Sample" }],
    step,
  );
}

test("Haiku prices one 120,000-token call at five times two 60,000-token calls", async () => {
  const short = stepUsage(haiku);
  await measure(short, 60_000);
  await measure(short, 60_000);
  expect(stepCostCents(short)).toBe(1.2);

  const long = stepUsage(haiku);
  await measure(long, 120_000);
  expect(stepCostCents(long)).toBe(6);
});

test("Haiku charges the long price starting at 100,001 prompt tokens", async () => {
  const exact = stepUsage(haiku);
  await measure(exact, 100_000, 1_000);
  expect(stepCostCents(exact)).toBe(1.05);

  const over = stepUsage(haiku);
  await measure(over, 100_001);
  expect(stepCostCents(over)).toBeCloseTo(5.00005, 8);
});

test.each([
  { cache: "reads", read: 20_000, write: 0, cents: 4.6 },
  { cache: "writes", read: 0, write: 20_000, cents: 5.75 },
])("cache $cache count toward prompt length and cost five times as much", async (row) => {
  const step = stepUsage(haiku);
  await measure(step, 90_000, 0, row.read, row.write);
  expect(stepCostCents(step)).toBeCloseTo(row.cents, 8);
});

test("only the long Haiku call on a step pays five times for input and output", async () => {
  const step = stepUsage(haiku);
  await measure(step, 120_000, 2_000);
  expect(stepCostCents(step)).toBe(6.5);
  await measure(step, 60_000, 1_000);
  expect(stepCostCents(step)).toBeCloseTo(7.15, 8);
  expect(step).toMatchObject({
    inputTokens: 180_000,
    outputTokens: 3_000,
    longInputTokens: 120_000,
    longOutputTokens: 2_000,
  });
});

test.each([
  { model: "claude-sonnet-5-5", cents: 21.6 },
  { model: "claude-unknown", cents: 21.7 },
])("$model records long calls at its usual price", async ({ model, cents }) => {
  const step = stepUsage(model);
  await measure(step, 90_000, 1_000, 10_000, 10_000);
  expect(stepCostCents(step)).toBeCloseTo(cents, 8);
  expect(step).toMatchObject({
    longInputTokens: 90_000,
    longCachedInputTokens: 10_000,
    longCacheWriteTokens: 10_000,
    longOutputTokens: 1_000,
  });
});

test("a timeout covers a cache write for the system prompt", () => {
  const step = stepUsage("claude-sonnet-5-5");
  addUnrecordedCall(step, {
    model: step.model,
    max_tokens: 1000,
    system: [{ type: "text", text: "x".repeat(35_000), cache_control: { type: "ephemeral" } }],
    messages: [{ role: "user", content: "Read it" }],
  });

  const written = { ...stepUsage(step.model), cacheWriteTokens: 15_910, outputTokens: 1000 };
  expect(stepCostCents(step)).toBeGreaterThanOrEqual(stepCostCents(written));
});

test("a long timeout prices the cached prefix once and preserves it across a retry", () => {
  const usage = reportUsage();
  const step = stepUsage(haiku);
  usage.extract = step;
  const before = structuredClone(usage);
  addUnrecordedCall(step, {
    model: haiku,
    max_tokens: 1000,
    system: [{ type: "text", text: "x".repeat(35_000), cache_control: { type: "ephemeral" } }],
    messages: [
      {
        role: "user",
        content: [
          { type: "text", text: "y".repeat(35_000), cache_control: { type: "ephemeral" } },
          { type: "text", text: "z".repeat(315_000) },
        ],
      },
    ],
  });

  const delta = usageDifference(usage, before);
  expect(stepCostCents(delta.extract)).toBeCloseTo(9.3977375, 8);
  expect(usageTotals(delta)).toEqual({ inputTokens: 0, outputTokens: 0 });
});

test("the full input estimate sets the Haiku price for each timeout", () => {
  const step = stepUsage(haiku);
  function reserve(chars: number) {
    addUnrecordedCall(step, {
      model: haiku,
      max_tokens: 20_000,
      messages: [{ role: "user", content: "x".repeat(chars) }],
    });
  }

  reserve(220_000);
  expect(stepCostCents(step)).toBe(1.8);
  reserve(220_001);
  expect(stepCostCents(step)).toBeCloseTo(10.80005, 8);
  expect(step).toMatchObject({
    unrecordedInputTokens: 200_001,
    unrecordedOutputTokens: 32_000,
    longInputTokens: 100_001,
    longOutputTokens: 16_000,
  });
});
