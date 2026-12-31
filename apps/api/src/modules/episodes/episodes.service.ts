import { createHash } from "node:crypto";
import type Anthropic from "@anthropic-ai/sdk";
import {
  buildEpisode,
  daysBetween,
  type Episode,
  type EpisodeVisit,
  proposeEpisode,
} from "@mediwise/engine";
import type { EpisodeFields } from "@mediwise/shared";
import { z } from "zod";
import { AppError } from "../../common/errors.js";
import { redraft } from "../../common/redraft.js";
import { maxEpisodePromptTokens } from "../../config/constants.js";
import { env } from "../../config/env.js";
import { log } from "../../middleware/logger.js";
import { estimateTokens } from "../assistant/index.js";
import { callTool, reportUsage, type StepUsage, stepUsage } from "../extraction/index.js";
import { findVisit } from "../findings/index.js";
import { type NarrativeRule, validateNarrative } from "../narrative/index.js";
import { getOwnedProfile } from "../profiles/index.js";
import { preference, reportChecks } from "../reports/index.js";
import {
  isDraftLimited,
  pendingRequest,
  purgePendingSaves,
  recordUsage,
  runPaidCall,
  stepCostCents,
  trackClaudeFailures,
} from "../spend/index.js";
import * as repo from "./episodes.repo.js";

const maxSummarySentences = 4;
const testAdvice =
  /\bretest|\b(further|more|another|next|repeat) (tests?|scans?)\b|\btest again\b/i;
const notFound = () => new AppError(404, "We could not find this episode");

function emptyToNull(note: string | undefined) {
  return note ? note : null;
}

/** A dismissed proposal stays hidden until a newer visit joins a run of ungrouped reports. */
export async function listEpisodes(userId: string, profileId: string) {
  await getOwnedProfile(userId, profileId);
  const [episodes, free, dismissedOn] = await Promise.all([
    repo.listEpisodes(profileId),
    repo.listFreeReports(profileId),
    repo.findDismissedOn(profileId),
  ]);
  const proposal = proposeEpisode(free);
  return {
    episodes,
    proposal: proposal && (!dismissedOn || proposal.to > dismissedOn) ? proposal : null,
  };
}

export async function dismissProposal(userId: string, profileId: string) {
  const { proposal } = await listEpisodes(userId, profileId);
  if (proposal) await repo.saveDismissedOn(profileId, proposal.to);
  return listEpisodes(userId, profileId);
}

/** Return 404 for foreign reports to hide their existence. */
async function ownedDoneReports(userId: string, profileId: string, ids: string[]) {
  const unique = [...new Set(ids)];
  const rows = await repo.listOwnedReports(userId, unique);
  if (rows.length !== unique.length) throw new AppError(404, "We could not find this report");
  if (rows.some((row) => row.profileId !== profileId)) {
    throw new AppError(422, "Select reports of the same person");
  }
  if (rows.some((row) => row.status !== "done")) {
    throw new AppError(422, "Wait until we read the report");
  }
  return rows;
}

export async function createEpisode(
  userId: string,
  profileId: string,
  input: Pick<EpisodeFields, "name"> & { note?: string; reportIds: string[] },
) {
  await getOwnedProfile(userId, profileId);
  const rows = await ownedDoneReports(userId, profileId, input.reportIds);
  const startedOn = rows.map(({ date }) => date).toSorted()[0]!;
  return repo.insertEpisode(
    { profileId, name: input.name, note: emptyToNull(input.note), startedOn },
    rows.map(({ id }) => id),
  );
}

export async function updateEpisode(
  userId: string,
  id: string,
  patch: Partial<EpisodeFields> & { endedOn?: string | null },
) {
  const episode = await repo.findOwnedEpisode(userId, id);
  if (!episode) throw notFound();
  if (patch.name === undefined && patch.note === undefined && patch.endedOn === undefined) {
    return { id };
  }
  if (patch.endedOn && patch.endedOn < episode.startedOn) {
    throw new AppError(422, "Select an end date on or after the start date");
  }
  await repo.updateEpisode(id, {
    name: patch.name,
    endedOn: patch.endedOn,
    note: patch.note === undefined ? undefined : emptyToNull(patch.note),
  });
  return { id };
}

/** Deleting an episode leaves its reports ungrouped. */
export async function deleteEpisode(userId: string, id: string) {
  if (!(await repo.findOwnedEpisode(userId, id))) throw notFound();
  await repo.deleteEpisode(userId, id);
  purgePendingSaves(id);
}

export async function setReportEpisode(userId: string, reportId: string, episodeId: string | null) {
  const [report] = await repo.listOwnedReports(userId, [reportId]);
  if (!report) throw new AppError(404, "We could not find this report");
  const leftEpisode = (previousId: string | null | undefined): previousId is string =>
    !!previousId && previousId !== episodeId;
  if (episodeId === null) {
    await repo.setReportEpisode(userId, reportId, null, leftEpisode);
    return { episodeId };
  }
  const episode = await repo.findOwnedEpisode(userId, episodeId);
  if (!episode) throw notFound();
  await ownedDoneReports(userId, episode.profileId, [reportId]);
  await repo.setReportEpisode(userId, reportId, { id: episodeId, date: report.date }, leftEpisode);
  return { episodeId };
}

function plural(count: number, one: string, other: string) {
  return `${count} ${count === 1 ? one : other}`;
}

/** Writes the summary from the grouped episode alone, for when Claude gives no summary that passes the validator. */
function engineSummary(episode: Episode) {
  const { timeline, repeated, outstanding, from, to } = episode;
  if (!from || !to) return ["This episode has no reports yet."];
  const sentences = [
    from === to
      ? `This episode has ${plural(timeline.length, "report", "reports")} from one day.`
      : `This episode has ${plural(timeline.length, "report", "reports")} over ${daysBetween(from, to)} days.`,
  ];
  if (repeated.length > 0) {
    sentences.push(`${plural(repeated.length, "marker has", "markers have")} more than one value.`);
    const improving = repeated.filter(({ direction }) => direction === "improving").length;
    const worsening = repeated.filter(({ direction }) => direction === "worsening").length;
    if (improving > 0)
      sentences.push(`${plural(improving, "of them is", "of them are")} improving.`);
    if (worsening > 0)
      sentences.push(`${plural(worsening, "of them is", "of them are")} worsening.`);
  }
  const once = outstanding.markers.length + outstanding.studies.length;
  if (once > 0) {
    sentences.push(
      `${plural(once, "result has", "results have")} watch or risk status and one value only.`,
    );
  }
  return sentences;
}

const summaryExample = {
  sentences: [
    { text: "This episode has five reports over six weeks.", citedKeys: [] },
    {
      text: "TSH moved from risk status to optimal status across three values.",
      citedKeys: ["tsh"],
    },
    { text: "The pelvis ultrasound of March shows no cyst.", citedKeys: ["study_c"] },
  ],
};

const system = `You write a short summary of one episode. An episode is a set of lab reports and scans of one person from a few weeks. The user message gives the episode facts and the episode key list. Call the write_summary tool once.

Rules:
1. Write 2 to ${maxSummarySentences} sentences. Each sentences item holds one sentence.
2. Each sentence has 20 words or fewer. Aim for 15 words. Name three markers or fewer in one sentence.
3. Do not use a semicolon. Use active voice. Do not use a phrasal verb.
4. Cite in citedKeys each marker and study that the sentence names, and only those. Copy each key exactly from the episode key list.
5. Start with the most important change from the first value to the last value. Do not list every marker.
6. Say what the facts say and nothing more. Do not add a cause, a diagnosis or a fact that is not in the facts.
7. Do not name or guess a condition that the episode could be about.
8. Keep every hedge. "May be low" stays "may be low". Never make a hedge into a fact.
9. Do not use diagnosis words. Do not write "you have", "diagnosed" or "disease".
10. Do not suggest a test, a retest or a scan. Do not tell the reader what to do. Do not name a drug.
11. Use these words: report, marker, value, study, status. Use the status names optimal, watch and risk. Give each marker one direction word, the one the facts give: improving, worsening or stable.
12. Keep the medical names the facts use, for example HbA1c or LDL.
13. Name a study by its kind, body region and month. Do not count studies or give them an order number.

A summary that passes every rule, as write_summary input:
${JSON.stringify(summaryExample)}`;

function summaryShape(key: z.ZodType<string>) {
  return z.object({
    sentences: z
      .array(
        z.object({
          text: z.string().trim().min(1).describe("One sentence of 20 words or fewer"),
          citedKeys: z
            .array(key)
            .describe("Keys from the episode key list that this sentence names"),
        }),
      )
      .min(1)
      .max(maxSummarySentences),
  });
}
const summarySchema = summaryShape(z.string());
type Sentence = z.infer<typeof summarySchema>["sentences"][number];

function summaryTool(keys: string[]): Anthropic.Tool {
  const key = keys.length > 0 ? z.enum(keys as [string, ...string[]]) : z.string();
  return {
    name: "write_summary",
    description: "Records the plain-English summary of one episode, one cited sentence at a time.",
    input_schema: z.toJSONSchema(summaryShape(key)) as Anthropic.Tool.InputSchema,
  };
}

/** Use letters because Claude mistook study_3 for the third ultrasound even when it was the second. */
function studyKey(index: number) {
  return `study_${String.fromCharCode(97 + (index % 26))}${index >= 26 ? index : ""}`;
}

/** Engine facts exclude private episode names and notes from the prompt. */
function episodeFacts(episode: Episode, total: number) {
  const byKey = (a: { markerKey: string }, b: { markerKey: string }) =>
    a.markerKey.localeCompare(b.markerKey);
  const repeated = episode.repeated.toSorted(byKey);
  const outstanding = episode.outstanding.markers.toSorted(byKey);
  const count = episode.timeline.length;
  const reports = count === total ? count : `newest ${count} of ${total}`;
  const status = (value: string | null) => (value ? value : "no status");
  const lines = [
    `Episode: ${reports} reports from ${episode.from} to ${episode.to}.`,
    "",
    "Episode key list. Cite only these keys.",
    "Markers with two values or more (key | name | values in date order with status | direction from first to last):",
    ...repeated.map(
      (m) =>
        `${m.markerKey} | ${m.name} | ${m.points.map((p) => `${p.value}${m.unit ? ` ${m.unit}` : ""} (${status(p.status)})`).join(", ")} | ${m.direction}`,
    ),
    "Markers with one value and watch or risk status (key | name | value | status):",
    ...outstanding.map(
      (m) =>
        `${m.markerKey} | ${m.name} | ${m.value ?? m.valueText}${m.unit ? ` ${m.unit}` : ""} | ${m.status}`,
    ),
    "Studies in date order (key | date | kind | body region | impression):",
    ...episode.studies.map(
      (s, index) =>
        `${studyKey(index)} | ${s.date} | ${s.kind} | ${s.bodyRegion ?? "not printed"} | ${(s.impression ?? "none").replace(/\s+/g, " ")}`,
    ),
  ];
  return lines.join("\n");
}

type Problem = { rule: NarrativeRule | "test_advice"; message: string; index?: number };

function validateSummary(sentences: Sentence[], allowed: Set<string>): Problem[] {
  const problems: Problem[] = validateNarrative(
    sentences.map((sentence) => ({ ...sentence, section: "The headline" as const })),
    allowed,
  );
  sentences.forEach(({ text }, index) => {
    if (testAdvice.test(text))
      problems.push({ rule: "test_advice", message: "It suggests a test.", index });
  });
  return problems;
}

async function writeSummary(facts: string, keys: string[], tool: Anthropic.Tool, usage: StepUsage) {
  const allowed = new Set(keys);
  const factsBlock: Anthropic.TextBlockParam = { type: "text", text: facts };
  const ask = "Write the summary for this episode with the write_summary tool.";
  const rejected: Problem["rule"][] = [];
  const result = await redraft(2, ask, async (text) => {
    const input = await callTool(tool, system, [factsBlock, { type: "text", text }], usage);
    const parsed = summarySchema.safeParse(input);
    let problems: Problem[];
    if (parsed.success) {
      const { sentences } = parsed.data;
      problems = validateSummary(sentences, allowed);
      if (problems.length === 0) return { value: sentences.map(({ text }) => text) };
    } else {
      const message =
        input === undefined ? "No write_summary call was made." : z.prettifyError(parsed.error);
      problems = [{ rule: "invalid_call", message }];
    }
    rejected.push(...problems.map(({ rule }) => rule));
    const reasons = problems.map(({ message, index }) =>
      index === undefined ? message : `"${parsed.data?.sentences[index]?.text}" ${message}`,
    );
    return {
      feedback: `We rejected your previous write_summary call:\n${reasons.map((reason) => `- ${reason}`).join("\n")}\nCall it again and fix every problem.`,
    };
  });
  if (result) return result;
  log.warn("Episode summary rejected twice", rejected);
  return null;
}

function byRow(a: Parameters<typeof preference>[0], b: Parameters<typeof preference>[0]) {
  const order = preference(b) - preference(a);
  if (order !== 0) return order;
  const left = JSON.stringify(a);
  const right = JSON.stringify(b);
  return left < right ? -1 : left > right ? 1 : 0;
}

function summaryInput({ page, summary, visits }: Awaited<ReturnType<typeof loadEpisode>>) {
  if (page.unchecked) return null;
  for (let dropped = 0; dropped < visits.length; dropped++) {
    const episode = buildEpisode(
      visits.slice(dropped).map((visit) => ({
        ...visit,
        markers: visit.markers.toSorted(byRow),
        studies: visit.studies.map((study) => ({
          ...study,
          measurements: study.measurements.toSorted(byRow),
        })),
      })),
    );
    const facts = episodeFacts(episode, visits.length);
    const keys = [
      ...episode.repeated.map(({ markerKey }) => markerKey),
      ...episode.outstanding.markers.map(({ markerKey }) => markerKey),
      ...episode.studies.map((_, index) => studyKey(index)),
    ];
    const tool = summaryTool(keys);
    if (estimateTokens(system + facts + JSON.stringify(tool)) > maxEpisodePromptTokens) continue;

    const model = env.ANTHROPIC_NARRATIVE_MODEL;
    const hash = createHash("sha256").update(`${model}\n${system}\n${facts}`).digest("hex");
    const cached = summary?.hash === hash ? (summary.sentences ?? engineSummary(page)) : null;
    return { facts, keys, tool, dropped, model, hash, cached };
  }
  return null;
}

/** Cache rejections as null to avoid paying twice. */
async function summarizeEpisode(
  userId: string,
  id: string,
  pendingSave: ReturnType<typeof pendingRequest>,
) {
  const current = await loadEpisode(userId, id);
  const { page } = current;
  const reportIds = current.visits.map(({ reportId }) => reportId);
  if (page.unchecked) return { ...page, summary: engineSummary(page) };
  const input = summaryInput(current);
  if (!input) {
    if (current.visits.length > 0 && current.summary?.sentences?.length) {
      await repo.saveSummary(id, { hash: "", sentences: null }, userId, reportIds);
      return readEpisodeSummary(userId, id);
    }
    return { ...page, summary: engineSummary(page) };
  }
  const { facts, keys, tool, dropped, model, hash, cached } = input;
  if (cached) return { ...page, summary: cached };
  const pending = pendingSave<string[] | null>("summary", userId, id, hash, reportIds);
  async function save(sentences: string[] | null) {
    try {
      await trackClaudeFailures(
        userId,
        repo.saveSummary(id, { hash, sentences }, userId, reportIds),
      );
      pending.drop();
    } catch (error) {
      pending.keep(
        sentences,
        userId,
        page.profileId,
        id,
        ...current.visits.map((visit) => visit.reportId),
      );
      log.warn("Episode summary save failed", error);
    }
    return sentences;
  }

  async function draft() {
    if (pending.value !== undefined) return save(pending.value);
    if (await isDraftLimited(userId)) return null;

    const usage = stepUsage(model);
    try {
      const sentences = await trackClaudeFailures(userId, writeSummary(facts, keys, tool, usage));
      if (sentences && dropped > 0) {
        sentences.push(
          dropped === 1
            ? "The summary does not include the oldest report."
            : `The summary does not include the ${dropped} oldest reports.`,
        );
      }
      return await save(sentences);
    } catch (error) {
      log.warn("Episode summary failed", error);
      return null;
    } finally {
      log.info(`Episode summary cost ${stepCostCents(usage).toFixed(4)} cents`, usage);
      await recordUsage(userId, { ...reportUsage(), narrative: usage }, { draft: true });
    }
  }

  const sentences = await draft();
  const latest = await validateEpisode(userId, id);
  const latestInput = summaryInput(latest);
  const members = new Set(reportIds);
  const unchanged =
    latestInput?.hash === hash &&
    latest.visits.length === members.size &&
    latest.visits.every(({ reportId }) => members.has(reportId));
  return {
    ...latest.page,
    summary: (unchanged ? sentences : latestInput?.cached) ?? engineSummary(latest.page),
  };
}

/** Retry the read locally because retrying the GET could pay for another summary. */
async function validateEpisode(userId: string, id: string) {
  try {
    return await loadEpisode(userId, id);
  } catch (error) {
    if (error instanceof AppError && error.status < 500) throw error;
  }
  try {
    return await loadEpisode(userId, id);
  } catch (error) {
    if (error instanceof AppError && error.status < 500) throw error;
    log.error(error);
    throw new AppError(500, "Internal Server Error", { code: "episode_validation_failed" });
  }
}

async function loadEpisode(userId: string, id: string) {
  const stored = await repo.findOwnedEpisode(userId, id);
  if (!stored) throw notFound();
  return episodeWithVisits(stored);
}

async function episodeWithVisits(
  stored: NonNullable<Awaited<ReturnType<typeof repo.findOwnedEpisode>>>,
) {
  const rows = await repo.listEpisodeReports(stored.id);
  const foundVisits = await Promise.all(
    rows.map(async ({ id: reportId }): Promise<EpisodeVisit[]> => {
      const found = await findVisit(reportId);
      return found ? [{ ...found.visit, reportId }] : [];
    }),
  );
  const visits = foundVisits.flat();
  const episode = buildEpisode(visits);
  const byId = new Map(rows.map((row) => [row.id, row]));
  const timeline = episode.timeline.map((row) => ({
    ...row,
    title: byId.get(row.reportId)?.title ?? null,
    markerCount: byId.get(row.reportId)?.markerCount ?? 0,
  }));
  const checks = reportChecks(rows);
  const { summary, ...fields } = stored;
  const page = {
    ...fields,
    ...episode,
    timeline,
    ...(checks.unchecked && checks),
  };
  return { page, summary, visits };
}

export async function currentEpisodeSummaryHash(userId: string, id: string) {
  const stored = await repo.findOwnedEpisode(userId, id);
  if (!stored) return null;
  return summaryInput(await episodeWithVisits(stored))?.hash ?? null;
}

export async function currentEpisodeSummary(userId: string, id: string) {
  const stored = await repo.findOwnedEpisode(userId, id);
  if (!stored?.summary?.sentences) return null;
  return summaryInput(await episodeWithVisits(stored))?.cached ?? null;
}

async function readEpisodeSummary(userId: string, id: string) {
  const current = await loadEpisode(userId, id);
  const cached = summaryInput(current)?.cached;
  return { ...current.page, summary: cached ?? engineSummary(current.page) };
}

export async function getEpisode(userId: string, id: string) {
  const pendingSave = pendingRequest();
  const initial = await loadEpisode(userId, id);
  const { page } = initial;
  if (page.unchecked || page.timeline.length === 0) {
    return { ...page, summary: engineSummary(page) };
  }
  if (initial.summary) {
    const cached = summaryInput(initial)?.cached;
    if (cached) return { ...page, summary: cached };
  }
  return runPaidCall(
    userId,
    () => summarizeEpisode(userId, id, pendingSave),
    () => readEpisodeSummary(userId, id),
  );
}
