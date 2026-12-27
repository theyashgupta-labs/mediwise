import type { ReportUsage, StepUsage } from "../extraction/index.js";

const sonnet = { input: 200, output: 1000, cacheRead: 0.05 };
const unknownModel = { ...sonnet, cacheRead: 0.1 };
const centsPerMTok: Record<string, { input: number; output: number; cacheRead: number }> = {
  "claude-haiku-5-5": { input: 10, output: 50, cacheRead: 0.1 },
  "claude-sonnet-5-5": sonnet,
};
const cacheWriteRate = 1.25;

/**
 * Price unknown models conservatively at Sonnet 5.5 with a 0.1 cache read rate.
 *
 * @remarks
 * Haiku 5.5 charges five times the base price for calls over 100,000 prompt tokens.
 * The totals already include those calls once.
 */
export function stepCostCents(step: StepUsage) {
  const price = centsPerMTok[step.model] ?? unknownModel;
  let input =
    step.inputTokens +
    step.cacheWriteTokens * cacheWriteRate +
    step.cachedInputTokens * price.cacheRead +
    (step.unrecordedInputTokens ?? 0) +
    (step.unrecordedCacheWriteTokens ?? 0) * (cacheWriteRate - 1);
  let output = step.outputTokens + (step.unrecordedOutputTokens ?? 0);
  if (step.model === "claude-haiku-5-5") {
    const longInput =
      (step.longInputTokens ?? 0) +
      (step.longUnrecordedCacheWriteTokens ?? 0) * (cacheWriteRate - 1) +
      (step.longCacheWriteTokens ?? 0) * cacheWriteRate +
      (step.longCachedInputTokens ?? 0) * price.cacheRead;
    input += 4 * longInput;
    output += 4 * (step.longOutputTokens ?? 0);
  }
  return (input * price.input + output * price.output) / 1_000_000;
}

/** Legacy totals-only jobs ran entirely on Sonnet 5.5. */
export function claudeCostCents(job: {
  usage: ReportUsage | null;
  inputTokens: number | null;
  outputTokens: number | null;
}) {
  if (job.usage)
    return Object.values(job.usage).reduce((sum, step) => sum + stepCostCents(step), 0);
  return stepCostCents({
    model: "claude-sonnet-5-5",
    inputTokens: job.inputTokens ?? 0,
    cachedInputTokens: 0,
    cacheWriteTokens: 0,
    outputTokens: job.outputTokens ?? 0,
  });
}
