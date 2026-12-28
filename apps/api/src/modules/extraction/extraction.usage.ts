import type Anthropic from "@anthropic-ai/sdk";
import { charsPerToken } from "../../config/constants.js";
import { env } from "../../config/env.js";

export type StepUsage = {
  model: string;
  inputTokens: number;
  cachedInputTokens: number;
  cacheWriteTokens: number;
  outputTokens: number;
  longInputTokens?: number;
  longCachedInputTokens?: number;
  longCacheWriteTokens?: number;
  longOutputTokens?: number;
  unrecordedCalls?: number;
  unrecordedInputTokens?: number;
  unrecordedOutputTokens?: number;
  unrecordedCacheWriteTokens?: number;
  longUnrecordedCacheWriteTokens?: number;
};
export type ReportUsage = {
  classify: StepUsage;
  extract: StepUsage;
  map: StepUsage;
  narrative: StepUsage;
  findings: StepUsage;
  studies: StepUsage;
  studyScans: StepUsage;
  translate?: StepUsage;
};

export function stepUsage(model: string): StepUsage {
  return { model, inputTokens: 0, cachedInputTokens: 0, cacheWriteTokens: 0, outputTokens: 0 };
}

/**
 * Avoid Haiku 5.5 for mapping and scanned studies.
 *
 * @remarks
 * It reversed HDL/LDL and misread QTc 433 as 483 in two of five scans.
 */
export function reportUsage(): ReportUsage {
  return {
    classify: stepUsage(env.ANTHROPIC_EXTRACT_MODEL),
    extract: stepUsage(env.ANTHROPIC_EXTRACT_MODEL),
    map: stepUsage(env.ANTHROPIC_MODEL),
    narrative: stepUsage(env.ANTHROPIC_NARRATIVE_MODEL),
    findings: stepUsage(env.ANTHROPIC_FINDINGS_MODEL),
    studies: stepUsage(env.ANTHROPIC_EXTRACT_MODEL),
    studyScans: stepUsage(env.ANTHROPIC_MODEL),
  };
}

const longPromptThreshold = 100_000;

export function addUsage(step: StepUsage, usage: Anthropic.Usage) {
  const cached = usage.cache_read_input_tokens ?? 0;
  const written = usage.cache_creation_input_tokens ?? 0;
  step.inputTokens += usage.input_tokens;
  step.cachedInputTokens += cached;
  step.cacheWriteTokens += written;
  step.outputTokens += usage.output_tokens;
  if (usage.input_tokens + cached + written > longPromptThreshold) {
    step.longInputTokens = (step.longInputTokens ?? 0) + usage.input_tokens;
    step.longCachedInputTokens = (step.longCachedInputTokens ?? 0) + cached;
    step.longCacheWriteTokens = (step.longCacheWriteTokens ?? 0) + written;
    step.longOutputTokens = (step.longOutputTokens ?? 0) + usage.output_tokens;
  }
}

const tokensPerImage = 4_800;
const unknownBlockTokens = 100_000;
const maxUnrecordedOutputTokens = 16_000;

export function addUnrecordedCall(
  step: StepUsage,
  body: Anthropic.MessageCreateParamsNonStreaming,
) {
  let chars = body.tools ? JSON.stringify(body.tools).length : 0;
  let extraTokens = 0;
  let cacheWrite = 0;
  const inputs = [body.system ?? [], ...body.messages.map((message) => message.content)];
  for (const content of inputs) {
    if (typeof content === "string") {
      chars += content.length;
      continue;
    }
    for (const block of content) {
      if (block.type === "text") chars += block.text.length;
      else if (block.type === "image") extraTokens += tokensPerImage;
      else extraTokens += unknownBlockTokens;
      if ("cache_control" in block && block.cache_control) {
        cacheWrite = Math.ceil(chars / charsPerToken) + extraTokens;
      }
    }
  }
  const input = Math.ceil(chars / charsPerToken) + extraTokens;
  const output = Math.min(body.max_tokens, maxUnrecordedOutputTokens);
  step.unrecordedCalls = (step.unrecordedCalls ?? 0) + 1;
  step.unrecordedInputTokens = (step.unrecordedInputTokens ?? 0) + input;
  step.unrecordedOutputTokens = (step.unrecordedOutputTokens ?? 0) + output;
  if (cacheWrite) {
    step.unrecordedCacheWriteTokens = (step.unrecordedCacheWriteTokens ?? 0) + cacheWrite;
  }
  if (input > longPromptThreshold) {
    if (cacheWrite) {
      step.longUnrecordedCacheWriteTokens = (step.longUnrecordedCacheWriteTokens ?? 0) + cacheWrite;
    }
    step.longInputTokens = (step.longInputTokens ?? 0) + input;
    step.longOutputTokens = (step.longOutputTokens ?? 0) + output;
  }
}

const optionalUsageFields = [
  "longInputTokens",
  "longCachedInputTokens",
  "longCacheWriteTokens",
  "longOutputTokens",
  "unrecordedCalls",
  "unrecordedInputTokens",
  "unrecordedOutputTokens",
  "unrecordedCacheWriteTokens",
  "longUnrecordedCacheWriteTokens",
] as const;

export function usageDifference(usage: ReportUsage, before: ReportUsage | null) {
  const difference = reportUsage();
  for (const key of Object.keys(usage) as (keyof ReportUsage)[]) {
    const step = usage[key];
    if (!step) continue;
    const previous = before?.[key];
    const delta: StepUsage = {
      model: step.model,
      inputTokens: step.inputTokens - (previous?.inputTokens ?? 0),
      cachedInputTokens: step.cachedInputTokens - (previous?.cachedInputTokens ?? 0),
      cacheWriteTokens: step.cacheWriteTokens - (previous?.cacheWriteTokens ?? 0),
      outputTokens: step.outputTokens - (previous?.outputTokens ?? 0),
    };
    for (const field of optionalUsageFields) {
      const added = (step[field] ?? 0) - (previous?.[field] ?? 0);
      if (added > 0) delta[field] = added;
    }
    difference[key] = delta;
  }
  return difference;
}

export function usageTotals(usage: ReportUsage) {
  const steps = Object.values(usage);
  return {
    inputTokens: steps.reduce(
      (sum, s) => sum + s.inputTokens + s.cachedInputTokens + s.cacheWriteTokens,
      0,
    ),
    outputTokens: steps.reduce((sum, s) => sum + s.outputTokens, 0),
  };
}
