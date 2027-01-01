import { createHash } from "node:crypto";
import type Anthropic from "@anthropic-ai/sdk";
import { coverageCap } from "@mediwise/engine";
import { z } from "zod";
import { AppError } from "../../common/errors.js";
import { redraft } from "../../common/redraft.js";
import { env } from "../../config/env.js";
import { log } from "../../middleware/logger.js";
import { callTool, reportUsage, type StepUsage, stepUsage } from "../extraction/index.js";
import { type NarrativeProblem, validateNarrative } from "../narrative/index.js";
import { reportChecks } from "../reports/index.js";
import {
  isDraftLimited,
  pendingRequest,
  recordUsage,
  runPaidCall,
  stepCostCents,
  trackClaudeFailures,
} from "../spend/index.js";
import {
  hasTrendPoints,
  listSeries,
  loadSeries,
  verdictChange,
  visitDate,
  watchConflict,
} from "../trends/index.js";
import * as repo from "./year-review.repo.js";

type Loaded = Awaited<ReturnType<typeof listSeries>>;
type Point = Loaded["series"][number]["points"][number];
type YearReview = Omit<NonNullable<ReturnType<typeof buildYearReview>>, "currentRiskOnly">;
type ReviewInput = { review: YearReview; currentRiskOnly: ReadonlySet<string> };

const windowMonths = 13;
const maxIntroSentences = 4;

function monthsBefore(date: string, months: number) {
  const day = new Date(`${date}T00:00:00Z`);
  day.setUTCMonth(day.getUTCMonth() - months);
  return day.toISOString().slice(0, 10);
}

function reading(point: Point) {
  return { value: point.value, status: point.status, date: visitDate(point) };
}

/**
 * Allow 13 months before the latest report for late annual tests.
 *
 * @remarks
 * Scores compare the first and last broadest panels to avoid false drops from narrow tests.
 * The latest pair can reveal worsening within risk that the first and last readings miss.
 */
export function buildYearReview(
  reports: Loaded["reports"],
  series: Loaded["series"],
  uncheckedReadings?: Loaded["uncheckedReadings"],
) {
  const last = reports.at(-1);
  if (!last) return null;
  const to = visitDate(last);
  const since = monthsBefore(to, windowMonths);
  const inWindow = reports.filter((report) => visitDate(report) >= since);
  const from = visitDate(inWindow[0]!);
  if (from === to) return null;

  const ids = new Map(inWindow.map((report, index) => [report.id, index]));
  const scored = inWindow.filter((report) => report.score !== null);
  const cap = (report: (typeof inWindow)[number]) => coverageCap(report.coverage ?? 100, 100);
  const broadest = Math.max(...scored.map(cap));
  const broad = scored.filter((report) => cap(report) === broadest);
  const [firstBroad, lastBroad] = [broad[0], broad.at(-1)];
  const twoDates = firstBroad && lastBroad && visitDate(firstBroad) !== visitDate(lastBroad);
  const labs = new Set(
    inWindow.flatMap((report) => report.labNames.map((name) => name.trim().toLowerCase())),
  );

  const moved = [];
  const stillAtRisk = [];
  const measuredOnce = [];
  const currentRiskOnly = new Set<string>();
  for (const item of series) {
    const { markerKey, name, unit, precision, points: all, textPoints = [] } = item;
    const texts = textPoints.filter((point) => ids.has(point.reportId));
    const start = texts[0];
    const end = texts.at(-1);
    if (
      start?.flagged &&
      end &&
      start.date !== end.date &&
      verdictChange("optimal", end.status) === "worsened"
    ) {
      moved.push({
        markerKey,
        name,
        unit: null,
        precision,
        direction: "worsened" as const,
        from: { value: start.value, date: start.date, status: start.status },
        to: { value: end.value, date: end.date, status: end.status },
      });
      continue;
    }
    const points = all.filter((point) => ids.has(point.reportId));
    const first = points[0];
    const latest = points.at(-1);
    if (!first || !latest) continue;
    const marker = { markerKey, name, unit, precision };
    if (points.length === 1) {
      measuredOnce.push({ ...marker, ...reading(first) });
      continue;
    }
    const change = verdictChange(first.flagged ? "optimal" : first.status, latest.status, {
      markerKey,
      unit,
      from: first.value,
      to: latest.value,
      calibratedLow: latest.calibratedRange?.low ?? null,
      calibratedHigh: latest.calibratedRange?.high ?? null,
    });
    const values = { from: reading(first), to: reading(latest) };
    const unchecked = uncheckedReadings?.get(markerKey);
    if (first.status === "risk" && latest.status === "risk") {
      const previous = points.at(-2)!;
      const recent =
        change === "same" && previous.status === "risk" && item.direction === "worsening";
      stillAtRisk.push({
        ...marker,
        ...values,
        ...(recent && { recentFrom: reading(previous) }),
        ...((change === "worsened" || recent) && { direction: "worsened" as const }),
      });
    } else if (change === "improved" || change === "worsened") {
      const withheld =
        change === "improved" &&
        unchecked &&
        inWindow
          .slice(ids.get(first.reportId)! + 1, ids.get(latest.reportId))
          .some(({ id }) => unchecked.has(id));
      moved.push({ ...marker, ...(!withheld && { direction: change }), ...values });
    } else if (latest.status === "risk") {
      stillAtRisk.push({ ...marker, ...values, direction: undefined });
      if (first.status === "unknown" && unchecked?.has(first.reportId)) {
        currentRiskOnly.add(markerKey);
      }
    }
  }

  const checks = reportChecks(inWindow);
  return {
    from,
    to,
    reportCount: inWindow.length,
    ...(checks.unchecked && checks),
    labCount: labs.size,
    score: {
      from: twoDates ? firstBroad.score : null,
      to: twoDates ? lastBroad.score : null,
    },
    moved,
    stillAtRisk,
    measuredOnce,
    currentRiskOnly,
  };
}

function needsEngineIntro({ review, currentRiskOnly }: ReviewInput) {
  if (review.unchecked || currentRiskOnly.size) return true;
  return review.moved.some(({ direction }) => !direction);
}

function plural(count: number, word: string) {
  return `${count} ${word}${count === 1 ? "" : "s"}`;
}

/** Writes the intro from the review data alone, for when Claude gives no intro that passes the validator. */
function engineIntro(input: ReviewInput) {
  const { review, currentRiskOnly } = input;
  const { score, moved, stillAtRisk, reportCount, labCount } = review;
  const better = moved.filter(({ direction }) => direction === "improved").length;
  const worse =
    moved.filter(({ direction }) => direction === "worsened").length +
    stillAtRisk.filter((item) => item.direction === "worsened" && !("recentFrom" in item)).length;
  const recent = stillAtRisk.flatMap((item) =>
    "recentFrom" in item && item.recentFrom
      ? [`${item.name} got worse from ${item.recentFrom.date} to ${item.to.date}.`]
      : [],
  );
  const sentences = [
    labCount > 0
      ? `This review covers ${plural(reportCount, "report")} from ${plural(labCount, "lab")}.`
      : `This review covers ${plural(reportCount, "report")}.`,
  ];
  if (score.from !== null && score.to !== null) {
    sentences.push(
      score.from === score.to
        ? `Your score stayed at ${score.to}.`
        : `Your score went from ${score.from} to ${score.to}.`,
    );
  }
  if (better > 0) sentences.push(`${plural(better, "marker")} moved to a better status.`);
  if (worse > 0) sentences.push(`${plural(worse, "marker")} got worse.`);
  sentences.push(...recent);
  if (!needsEngineIntro(input) && moved.length === 0 && worse === 0 && recent.length === 0) {
    sentences.push("No marker moved to a different status.");
  }
  const continuedRisk = stillAtRisk.length - currentRiskOnly.size;
  if (continuedRisk > 0) {
    sentences.push(`${plural(continuedRisk, "marker")} kept risk status.`);
  }
  for (const { name } of stillAtRisk.filter((row) => currentRiskOnly.has(row.markerKey))) {
    sentences.push(`${name} has risk status in the latest reading.`);
  }
  for (const { name } of moved.filter(({ direction }) => !direction)) {
    sentences.push(
      `We cannot confirm the change in ${name} because we could not check a reading between these results.`,
    );
  }
  return sentences;
}

const introExample = {
  sentences: [
    { text: "Your score went from 78 to 84 across two reports.", citedKeys: [] },
    { text: "Vitamin D moved from risk to watch status.", citedKeys: ["vitamin_d"] },
    {
      text: "LDL cholesterol kept its risk status in both reports.",
      citedKeys: ["ldl_cholesterol"],
    },
  ],
};

const system = `You write a short intro for the year in review of one person's lab reports. The user message gives the review facts and the review key list. Call the write_intro tool once.

Rules:
1. Write 2 to ${maxIntroSentences} sentences. Each sentences item holds one sentence.
2. Each sentence has 20 words or fewer. Aim for 15 words. Name three markers or fewer in one sentence.
3. Do not use a semicolon. Use active voice. Do not use a phrasal verb.
4. Cite in citedKeys each marker that the sentence names, and only those. Copy each key exactly from the review key list.
5. Start with the most important change. Do not list every marker.
6. Say what the facts say and nothing more. Do not add a cause, a diagnosis or a fact that is not in the facts.
7. Keep every hedge. "May be low" stays "may be low". Never make a hedge into a fact.
8. Do not use diagnosis words. Do not write "you have", "diagnosed" or "disease".
9. Do not name a drug. Do not give a supplement dose. Do not tell the reader what to do.
10. Use these words: report, marker, value, score, status. Use the status names optimal, watch and risk.
11. Keep the medical names the facts use, for example HbA1c or LDL.

An intro that passes every rule, as write_intro input:
${JSON.stringify(introExample)}`;

function introShape(key: z.ZodType<string>) {
  return z.object({
    sentences: z
      .array(
        z.object({
          text: z.string().trim().min(1).describe("One sentence of 20 words or fewer"),
          citedKeys: z
            .array(key)
            .describe("Keys from the review key list that this sentence names"),
        }),
      )
      .min(1)
      .max(maxIntroSentences),
  });
}
const introSchema = introShape(z.string());

function introTool(keys: string[]): Anthropic.Tool {
  const key = keys.length > 0 ? z.enum(keys as [string, ...string[]]) : z.string();
  return {
    name: "write_intro",
    description:
      "Records the plain-English intro of one year in review, one cited sentence at a time.",
    input_schema: z.toJSONSchema(introShape(key)) as Anthropic.Tool.InputSchema,
  };
}

function reviewFacts(review: YearReview) {
  const value = (reading: { value: number | string; status: string }, unit: string | null) => {
    const status = reading.status === "unknown" ? "no status" : reading.status;
    if (typeof reading.value === "string") return status;
    return `${reading.value}${unit ? ` ${unit}` : ""} (${status})`;
  };
  const lines = [
    `Review window: ${review.from} to ${review.to}. Reports: ${review.reportCount}. Labs: ${review.labCount}.`,
    `Score: ${review.score.from ?? "none"} at the start, ${review.score.to ?? "none"} at the end.`,
    "",
    "Review key list. Cite only these keys.",
    "Markers that moved or got worse (key | name | first value | last value | change):",
    ...review.moved.map(
      (m) =>
        `${m.markerKey} | ${m.name} | ${value(m.from, m.unit)} | ${value(m.to, m.unit)} | ${m.direction}`,
    ),
    "Markers that kept risk status (key | name | earlier value | last value | change):",
    ...review.stillAtRisk.map((m) => {
      const marker = `${m.markerKey} | ${m.name}`;
      if ("recentFrom" in m && m.recentFrom) {
        const dated = (point: typeof m.from) => `${value(point, m.unit)} on ${point.date}`;
        return [
          `${marker} | ${dated(m.from)} | ${dated(m.to)} | kept risk status over the year`,
          `${marker} | ${dated(m.recentFrom)} | ${dated(m.to)} | worsened recently. Include both recent dates.`,
        ].join("\n");
      }
      return `${marker} | ${value(m.from, m.unit)} | ${value(m.to, m.unit)} | ${m.direction ?? ""}`;
    }),
    "Markers measured once, with no trend (key | name | value):",
    ...review.measuredOnce.map((m) => `${m.markerKey} | ${m.name} | ${value(m, m.unit)}`),
  ];
  return lines.join("\n");
}

async function writeIntro(
  facts: string,
  keys: string[],
  usage: StepUsage,
  shouldStop: () => Promise<boolean>,
) {
  const allowed = new Set(keys);
  const tool = introTool(keys);
  const factsBlock: Anthropic.TextBlockParam = { type: "text", text: facts };
  const ask = "Write the intro for this year in review with the write_intro tool.";
  const rejected: NarrativeProblem["rule"][] = [];
  const result = await redraft<string[] | null>(2, ask, async (text) => {
    if (text !== ask && (await shouldStop())) return { value: null };
    const input = await callTool(tool, system, [factsBlock, { type: "text", text }], usage);
    const parsed = introSchema.safeParse(input);
    let problems: NarrativeProblem[];
    if (parsed.success) {
      const { sentences } = parsed.data;
      problems = validateNarrative(
        sentences.map((sentence) => ({ ...sentence, section: "The headline" as const })),
        allowed,
      );
      if (problems.length === 0) return { value: sentences.map(({ text }) => text) };
    } else {
      const message =
        input === undefined ? "No write_intro call was made." : z.prettifyError(parsed.error);
      problems = [{ rule: "invalid_call", message }];
    }
    rejected.push(...problems.map(({ rule }) => rule));
    const reasons = problems.map(({ message, index }) =>
      index === undefined ? message : `"${parsed.data?.sentences[index]?.text}" ${message}`,
    );
    return {
      feedback: `We rejected your previous write_intro call:\n${reasons.map((reason) => `- ${reason}`).join("\n")}\nCall it again and fix every problem.`,
    };
  });
  if (result !== undefined) return result;
  log.warn("Year review intro rejected twice", rejected);
  return null;
}

function introHash(model: string, facts: string) {
  return createHash("sha256").update(`${model}\n${system}\n${facts}`).digest("hex");
}

function reviewIntroHash(input: ReviewInput, model = env.ANTHROPIC_NARRATIVE_MODEL) {
  return needsEngineIntro(input) ? null : introHash(model, reviewFacts(input.review));
}

export async function currentYearReviewIntroHash(userId: string, profileId: string) {
  const loaded = await listSeries(userId, profileId).catch((error: unknown) => {
    if (error instanceof AppError && error.status === 404) return null;
    throw error;
  });
  if (!loaded) return null;
  const review = buildYearReview(loaded.reports, loaded.series, loaded.uncheckedReadings);
  if (!review) return null;
  return reviewIntroHash({ review, currentRiskOnly: review.currentRiskOnly });
}

function reviewConflicts(
  { series, readings, studyDays }: Awaited<ReturnType<typeof loadSeries>>,
  from: string,
) {
  const byMarker = new Map<string, string[]>();
  if (!readings) return [];
  const keys = new Set([...readings.keys(), ...(studyDays?.keys() ?? [])]);
  for (const key of keys) {
    if (!studyDays?.has(key) && (readings.get(key)?.length ?? 0) < 2) continue;
    const separator = key.lastIndexOf(":");
    const markerKey = key.slice(0, separator);
    const date = key.slice(separator + 1);
    if (date < from) continue;
    const dates = byMarker.get(markerKey) ?? [];
    dates.push(date);
    byMarker.set(markerKey, dates);
  }
  return series.flatMap((item) => {
    const { markerKey, name } = item;
    const dates = byMarker.get(markerKey);
    if (!dates) return [];
    const legacyIncludesText =
      hasTrendPoints(item) &&
      !dates.some((date) => watchConflict(readings, markerKey, date, false));
    const days = dates.sort().flatMap((date) => {
      const groups = studyDays?.get(`${markerKey}:${date}`)?.values();
      const existing = watchConflict(readings, markerKey, date, legacyIncludesText, groups);
      const withText = legacyIncludesText ? undefined : watchConflict(readings, markerKey, date);
      if (!withText?.textReadings) return existing ? [existing] : [];
      if (!existing) return [withText];

      const seen = new Set(existing.readings.map((reading) => JSON.stringify(reading)));
      const added = withText.readings.filter((reading) => !seen.has(JSON.stringify(reading)));
      return [{ ...withText, readings: [...existing.readings, ...added] }];
    });
    return days.length ? [{ markerKey, name, days }] : [];
  });
}

async function loadReview(userId: string, profileId: string) {
  const loaded = await loadSeries(userId, profileId, true);
  const { reports, series } = loaded;
  const built = buildYearReview(reports, series, loaded.uncheckedReadings);
  if (!built) {
    throw new AppError(404, "A year in review needs two reports from one year");
  }
  const { currentRiskOnly, ...review } = built;
  const reportIds = reports
    .filter((report) => visitDate(report) >= review.from)
    .map(({ id }) => id);
  const conflicts = reviewConflicts(loaded, review.from);
  return {
    review,
    currentRiskOnly,
    reportIds,
    hasConflicts: conflicts.length > 0,
    presentation: { ...(conflicts.length > 0 && { conflicts }) },
  };
}

function pausedConflictIntro({
  conflicts,
}: Awaited<ReturnType<typeof loadReview>>["presentation"]) {
  return conflicts ? null : ["We paused the intro because readings disagreed."];
}

/** Hash model, prompt and facts so changed inputs invalidate the intro. */
async function cachedIntro(profileId: string, input: ReviewInput, hash: string | null) {
  if (hash === null) return engineIntro(input);
  const cached = await repo.findIntro(profileId);
  if (cached?.hash !== hash) return null;
  return cached.sentences ?? engineIntro(input);
}

/** Home loads on every visit, so defer paid generation until explicitly requested. */
export async function getYearReview(userId: string, profileId: string) {
  const loaded = await loadReview(userId, profileId);
  const { review, presentation, hasConflicts } = loaded;
  const hash = reviewIntroHash(loaded);
  const intro = hasConflicts ? null : await cachedIntro(profileId, loaded, hash);
  return { ...review, ...presentation, intro };
}

/** Cache rejected intros as null to avoid repeat charges, but leave over-budget fallbacks uncached for later generation. */
export async function writeYearReviewIntro(userId: string, profileId: string) {
  const pendingSave = pendingRequest();
  const initial = await loadReview(userId, profileId);
  const { review: initialReview, presentation: preview, hasConflicts: hadConflicts } = initial;
  const model = env.ANTHROPIC_NARRATIVE_MODEL;
  const initialHash = reviewIntroHash(initial, model);
  const cached = await cachedIntro(profileId, initial, initialHash);
  if (cached) return { ...initialReview, ...preview, intro: hadConflicts ? null : cached };

  return runPaidCall(userId, async () => {
    const loaded = await loadReview(userId, profileId);
    const { review, reportIds, presentation, hasConflicts } = loaded;
    const conflict = hadConflicts || hasConflicts;
    if (needsEngineIntro(loaded)) {
      const intro = conflict ? pausedConflictIntro(presentation) : engineIntro(loaded);
      return { ...review, ...presentation, intro };
    }
    const facts = reviewFacts(review);
    const hash = introHash(model, facts);
    const pending = pendingSave<string[] | null>("intro", userId, profileId, hash, reportIds);
    async function save(sentences: string[] | null) {
      try {
        await trackClaudeFailures(
          userId,
          repo.saveIntro(profileId, { hash, sentences }, userId, reportIds),
        );
        pending.drop();
      } catch (error) {
        pending.keep(sentences, userId, profileId, `reports:${profileId}`);
        log.warn("Year review intro save failed", error);
      }
      return sentences;
    }

    if (conflict) {
      if (pending.value === undefined) {
        return { ...review, ...presentation, intro: pausedConflictIntro(presentation) };
      }
      await save(pending.value);
      const latest = await loadReview(userId, profileId);
      return {
        ...latest.review,
        ...latest.presentation,
        intro: pausedConflictIntro(latest.presentation),
      };
    }

    const stored = await cachedIntro(profileId, loaded, hash);
    if (stored) return { ...review, intro: stored };

    async function draft() {
      if (pending.value !== undefined) return save(pending.value);
      if (await isDraftLimited(userId)) return null;
      const latest = await loadReview(userId, profileId);
      if (latest.hasConflicts || needsEngineIntro(latest)) return null;

      const keys = [...review.moved, ...review.stillAtRisk, ...review.measuredOnce].map(
        ({ markerKey }) => markerKey,
      );
      const usage = stepUsage(model);
      let reloadFailed = false;
      try {
        const sentences = await trackClaudeFailures(
          userId,
          writeIntro(facts, keys, usage, () =>
            loadReview(userId, profileId).then(
              (latest) => latest.hasConflicts || needsEngineIntro(latest),
              () => {
                reloadFailed = true;
                return true;
              },
            ),
          ),
        );
        return reloadFailed ? null : await save(sentences);
      } catch (error) {
        log.warn("Year review intro failed", error);
        return null;
      } finally {
        log.info(`Year review intro cost ${stepCostCents(usage).toFixed(4)} cents`, usage);
        await recordUsage(userId, { ...reportUsage(), narrative: usage }, { draft: true });
      }
    }

    const sentences = await draft();
    const latest = await loadReview(userId, profileId);
    if (latest.hasConflicts) {
      return { ...latest.review, ...latest.presentation, intro: null };
    }
    const latestHash = reviewIntroHash(latest, model);
    const members = new Set(reportIds);
    const unchanged =
      latestHash === hash &&
      latest.reportIds.length === members.size &&
      latest.reportIds.every((id) => members.has(id));
    const intro = unchanged ? sentences : await cachedIntro(profileId, latest, latestHash);
    return { ...latest.review, intro: intro ?? engineIntro(latest) };
  });
}
