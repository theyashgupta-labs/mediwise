import { expect, test } from "vitest";
import { addUnrecordedCall, reportUsage, stepUsage, usageDifference } from "./extraction.usage.js";

const held = {
  unrecordedCalls: 1,
  unrecordedInputTokens: 650,
  unrecordedOutputTokens: 16_000,
};

test("a stale attempt keeps only new unrecorded calls and their token allowances", () => {
  const before = reportUsage();
  Object.assign(before.extract, held);
  Object.assign(before.map, held);
  Object.assign(before.classify, held);
  const usage = structuredClone(before);
  usage.classify = stepUsage(before.classify.model);
  Object.assign(usage.extract, {
    unrecordedCalls: 3,
    unrecordedInputTokens: 2_000,
    unrecordedOutputTokens: 48_000,
  });
  Object.assign(usage.narrative, held);

  const expected = reportUsage();
  Object.assign(expected.extract, {
    unrecordedCalls: 2,
    unrecordedInputTokens: 1_350,
    unrecordedOutputTokens: 32_000,
  });
  Object.assign(expected.narrative, held);
  expect(usageDifference(usage, before)).toStrictEqual(expected);
});

test("a first attempt keeps the allowance on the optional translation step", () => {
  const usage = reportUsage();
  usage.translate = { ...stepUsage("claude-haiku-5-5"), ...held };

  expect(usageDifference(usage, null)).toStrictEqual(usage);
});

test("a timeout allows 1,000 input tokens for 2,200 characters", () => {
  const step = stepUsage("claude-haiku-5-5");
  addUnrecordedCall(step, {
    model: step.model,
    max_tokens: 1000,
    messages: [{ role: "user", content: "x".repeat(2200) }],
  });
  expect(step.unrecordedInputTokens).toBe(1000);
});

test("a timed-out scan counts every image and the text at the long prompt rate", () => {
  const step = stepUsage("claude-haiku-5-5");
  const image = {
    type: "image",
    source: { type: "base64", media_type: "image/jpeg", data: "AAAA" },
  } as const;
  const images = Array.from({ length: 25 }, () => image);
  addUnrecordedCall(step, {
    model: step.model,
    max_tokens: 16_000,
    messages: [{ role: "user", content: [...images, { type: "text", text: "Scan 25" }] }],
  });

  expect(step).toMatchObject({
    unrecordedInputTokens: 120_004,
    longInputTokens: 120_004,
    longOutputTokens: 16_000,
  });
});

test("the output allowance respects each request limit up to 16,000 tokens", () => {
  const step = stepUsage("claude-haiku-5-5");
  for (const limit of [500, 20_000]) {
    addUnrecordedCall(step, {
      model: step.model,
      max_tokens: limit,
      messages: [{ role: "user", content: "Test panel" }],
    });
  }
  expect(step.unrecordedOutputTokens).toBe(16_500);
});

test("a retry keeps only the long tokens added since the previous attempt", () => {
  const before = reportUsage();
  Object.assign(before.extract, {
    inputTokens: 120_000,
    cachedInputTokens: 2_000,
    cacheWriteTokens: 3_000,
    outputTokens: 400,
    longInputTokens: 120_000,
    longCachedInputTokens: 2_000,
    longCacheWriteTokens: 3_000,
    longOutputTokens: 400,
  });
  const usage = structuredClone(before);
  Object.assign(usage.extract, {
    inputTokens: 250_000,
    cachedInputTokens: 6_000,
    cacheWriteTokens: 8_000,
    outputTokens: 1_100,
    longInputTokens: 230_000,
    longCachedInputTokens: 6_000,
    longCacheWriteTokens: 8_000,
    longOutputTokens: 1_000,
  });

  expect(usageDifference(usage, before).extract).toMatchObject({
    inputTokens: 130_000,
    cachedInputTokens: 4_000,
    cacheWriteTokens: 5_000,
    outputTokens: 700,
    longInputTokens: 110_000,
    longCachedInputTokens: 4_000,
    longCacheWriteTokens: 5_000,
    longOutputTokens: 600,
  });
});
