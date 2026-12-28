import { createHash, randomUUID } from "node:crypto";
import Anthropic from "@anthropic-ai/sdk";
import {
  bloodSugarKeys,
  hedgeStoredFinding,
  patterns,
  repeatReadings,
  reportPattern,
} from "@mediwise/engine";
import type { AssistantAnswer, AssistantCite, AssistantRefusalKind } from "@mediwise/shared";
import type { AssistantReviewVerdict } from "../../db/schema.js";
import { AppError } from "../../common/errors.js";
import { dayMs } from "../../config/constants.js";
import { env } from "../../config/env.js";
import { log } from "../../middleware/logger.js";
import { callTool, reportUsage, type StepUsage, stepUsage } from "../extraction/index.js";
import { currentEpisodeSummary } from "../episodes/index.js";
import { findVisits, listFindings } from "../findings/index.js";
import { hasConsent } from "../consents/index.js";
import { getOwnedProfile } from "../profiles/index.js";
import { ageOn } from "../reports/index.js";
import {
  atClaudeFailureLimit,
  isAtMonthlyCostLimit,
  isOverBudget,
  pendingRequest,
  purgePendingSaves,
  recordClaudeFailure,
  recordUsage,
  stepCostCents,
} from "../spend/index.js";
import { type AssistantContext, buildContext, nameOf } from "./assistant.context.js";
import type { QuestionCounts } from "../../db/fragments.js";
import { assertQuestionLeft, questionsLeftOf } from "../credits/index.js";
import {
  dailyCapCopy,
  minuteLimitCopy,
  questionsPerDay,
  questionsPerMinute,
  refusalCopy,
  reviewConsentCopy,
  unavailableCopy,
} from "./assistant.copy.js";
import { gateQuestion } from "./assistant.gate.js";
import { answerSystem, answerTool } from "./assistant.prompt.js";
import * as repo from "./assistant.repo.js";
import type { AskQuestionInput } from "./assistant.schemas.js";
import {
  type AnswerInput,
  type AnswerProblem,
  shownSentences,
  validateAnswer,
} from "./assistant.validator.js";

const chatLimit = 50;
const historyPairs = 3;
const historyRows = 10;
const minuteMs = 60 * 1000;
const askedAt = new Map<string, number[]>();
const lostCalls = new Map<string, { at: number; stored: boolean }[]>();

type StoredQuestion = Omit<
  Awaited<ReturnType<typeof repo.listQuestions>>[number],
  "question" | "answer"
> & { question: string; answer: AssistantAnswer };

function matchingQuestion(
  existing: Awaited<ReturnType<typeof repo.findQuestion>>,
  profileId: string | null | undefined,
  question: string,
  kept = false,
) {
  if (!existing) return;
  const { profileId: storedProfile, clearedAt, ...row } = existing;
  if (clearedAt) return kept ? row : undefined;
  if (storedProfile === profileId && row.question === question) return row;
}

function toItem({ answer, refusalKind, flaggedAt, ...row }: StoredQuestion) {
  return {
    ...row,
    refusalKind,
    sentences: answer.sentences,
    copy: refusalKind ? refusalCopy[refusalKind] : null,
    flagged: flaggedAt !== null,
  };
}

const patternsByKey = new Map(patterns.map((pattern) => [pattern.key, pattern]));

function byId<Row extends { id: string }>(rows: Row[]) {
  return new Map(rows.map((row) => [row.id, row]));
}

/**
 * Hide labels for deleted or foreign citations to prevent disclosure.
 *
 * @remarks
 * Fall back to report titles for replaced rows and drop missing pattern targets to avoid broken links.
 */
async function withChips(userId: string, items: ReturnType<typeof toItem>[]) {
  const cites = items.flatMap(({ sentences }) => sentences.flatMap(({ cites }) => cites));
  const targets = (kind: AssistantCite["kind"]) => [
    ...new Set(cites.flatMap((cite) => (cite.kind === kind && cite.target ? [cite.target] : []))),
  ];
  const rows = await repo.findCiteRows(userId, {
    reports: [...new Set(cites.flatMap(({ reportId }) => (reportId ? [reportId] : [])))],
    studies: targets("study"),
    findings: targets("finding"),
    followUps: targets("follow_up"),
    episodes: targets("episode"),
  });
  const reports = byId(rows.reports);
  const sugarReports = new Set(
    cites.flatMap(({ kind, target, reportId }) =>
      kind === "pattern" && target === "prediabetes" && reportId && reports.has(reportId)
        ? [reportId]
        : [],
    ),
  );
  const sugarRows = sugarReports.size
    ? await repo.findMarkerFacts(
        userId,
        [...sugarReports].flatMap((reportId) =>
          bloodSugarKeys.map((markerKey) => ({ reportId, markerKey })),
        ),
      )
    : [];
  const sugarNames = new Map<string, string>();
  await Promise.all(
    [...sugarReports].map(async (id) => {
      const stored = reports.get(id)?.patterns?.find(({ key }) => key === "prediabetes");
      const source = stored?.name
        ? stored
        : { ...patternsByKey.get("prediabetes")!, matched: [], ...stored };
      const markers = sugarRows.filter((row) => row.reportId === id);
      const pattern = reportPattern(source, markers);
      const repeats =
        stored && pattern.severity !== "risk"
          ? repeatReadings(markers, await listFindings(id, userId))
          : [];
      sugarNames.set(id, repeats.length ? reportPattern(source, repeats).name : pattern.name);
    }),
  );
  const studies = byId(rows.studies);
  const findings = byId(rows.findings.map(hedgeStoredFinding));
  const followUps = byId(rows.followUps);
  const episodes = byId(rows.episodes);
  const deleted = { label: null, labName: null, date: null, deleted: true };

  const chip = (cite: AssistantCite) => {
    const report = cite.reportId ? reports.get(cite.reportId) : undefined;
    if (cite.reportId && !report) return { ...cite, ...deleted };
    const inReport = <Row extends { reportId: string }>(row: Row | undefined) =>
      row?.reportId === cite.reportId ? row : undefined;
    const shown = {
      label: report?.title ?? null,
      labName: report?.labName ?? null,
      date: report?.date ?? null,
      deleted: false,
    };
    const target = cite.target ?? "";
    switch (cite.kind) {
      case "value":
      case "catalog":
        return { ...cite, ...shown, label: nameOf(target, target) };
      case "study": {
        const study = inReport(studies.get(target));
        if (!study) return { ...cite, ...shown };
        return {
          ...cite,
          ...shown,
          label: [study.kind, study.bodyRegion].filter(Boolean).join(", "),
          labName: study.labName ?? shown.labName,
          date: study.performedAt ?? shown.date,
        };
      }
      case "finding":
        return { ...cite, ...shown, label: inReport(findings.get(target))?.title ?? shown.label };
      case "follow_up":
        return { ...cite, ...shown, label: inReport(followUps.get(target))?.title ?? shown.label };
      case "pattern": {
        const stored = report?.patterns?.find(({ key }) => key === target);
        const pattern = stored?.name ? stored : patternsByKey.get(target);
        const sugar = target === "prediabetes" && report ? sugarNames.get(report.id) : undefined;
        return {
          ...cite,
          ...shown,
          target: stored ? target : null,
          label: sugar ?? pattern?.name ?? shown.label,
        };
      }
      case "episode": {
        const episode = episodes.get(target);
        if (!episode) return { ...cite, ...deleted };
        return { ...cite, ...shown, label: episode.name, date: episode.startedOn };
      }
      case "link":
        return { ...cite, ...shown, label: null };
      default:
        return { ...cite, ...shown };
    }
  };
  return items.map((item) => ({
    ...item,
    sentences: item.sentences.map((sentence) => ({ ...sentence, cites: sentence.cites.map(chip) })),
  }));
}

async function withChip(userId: string, row: StoredQuestion) {
  const [item] = await withChips(userId, [toItem(row)]);
  return item!;
}

/** Writes the question turn: the last pairs of the chat, oldest first, the open report and the new question. */
export function askText(
  question: string,
  history: Pick<StoredQuestion, "question" | "answer" | "refusalKind">[],
  focus?: string,
) {
  const pairs = history.toReversed().map(({ question: earlier, answer, refusalKind }) => {
    const said = [
      ...answer.sentences.map(({ text }) => text),
      ...(refusalKind ? [refusalCopy[refusalKind]] : []),
    ].join(" ");
    return `Question: ${earlier}\nAnswer: ${said}`;
  });
  return [
    ...(pairs.length > 0
      ? [`Earlier questions of this chat, oldest first:\n${pairs.join("\n")}\n`]
      : []),
    ...(focus ? [`The person has ${focus} open.`] : []),
    `New question: ${question}`,
    "Answer with the answer_question tool.",
  ].join("\n");
}

/** Only age reaches the prompt because the encrypted birth date must stay private. */
export function withAge({ person, ...rest }: repo.StoredSnapshot, today: string) {
  const { dateOfBirth, ...known } = person;
  return {
    ...rest,
    person: { ...known, ageYears: dateOfBirth ? ageOn(dateOfBirth, today) : null },
  };
}

/** Cache the profile for five-minute follow-ups and retry validation once with feedback. */
export async function writeAnswer(
  context: AssistantContext,
  ask: string,
  usage: StepUsage,
): Promise<{ input?: AnswerInput; problems: AnswerProblem[] }> {
  const profile: Anthropic.TextBlockParam = {
    type: "text",
    text: context.text,
    cache_control: { type: "ephemeral" },
  };
  const problems: AnswerProblem[] = [];
  const attempt = async (text: string) => {
    const raw = await callTool(answerTool, answerSystem, [profile, { type: "text", text }], usage);
    const { input, problems: found } = validateAnswer(raw, context);
    problems.push(...found);
    return { raw, input, problems: found };
  };
  const first = await attempt(ask);
  if (first.problems.length === 0) return { input: first.input, problems };
  const second = await attempt(retryText(ask, first.raw, first.problems));
  return { input: second.problems.length === 0 ? second.input : undefined, problems };
}

function retryText(ask: string, raw: unknown, problems: AnswerProblem[]) {
  return `${ask}\n\nWe rejected this answer_question input: ${JSON.stringify(raw ?? null)}\nProblems:\n${problems
    .map(({ message }) => `- ${message}`)
    .join("\n")}\nCall answer_question again with an answer that passes every rule.`;
}

function toAnswer(input: AnswerInput, context: AssistantContext): AssistantAnswer {
  return {
    sentences: shownSentences(input).map(({ text, cites }) => ({
      text,
      cites: cites.flatMap((ref) => context.refs.get(ref)?.cite ?? []),
    })),
  };
}

function nextQuestionId(userId: string, id: string) {
  const hash = createHash("sha256").update(`${userId}:${id}`).digest("hex");
  return [
    hash.slice(0, 8),
    hash.slice(8, 12),
    `8${hash.slice(13, 16)}`,
    `8${hash.slice(17, 20)}`,
    hash.slice(20, 32),
  ].join("-");
}

/** Log only the database code because Drizzle includes private questions and answers in errors. */
async function store(
  ticket: QuestionTicket,
  row: Parameters<typeof repo.insertQuestion>[0],
  payment = { prepaid: false, limited: false },
  kept = false,
  onFailure?: (id: string, cleared: boolean) => void,
): Promise<StoredQuestion> {
  try {
    let charged = false;
    const charge = (counts: QuestionCounts) => {
      charged = questionsLeftOf(counts) >= 1;
      return charged;
    };
    const cited = row.answer.sentences.some(({ cites }) => cites.length > 0);
    const chargeable = cited && row.refusalKind !== "fallback";
    const saved = await repo.insertQuestion(
      row,
      chargeable && !payment.prepaid && !payment.limited ? charge : undefined,
      () => ticket.clears.length > 0,
    );
    const response = (stored: Pick<StoredQuestion, "id" | "createdAt" | "flaggedAt">) => ({
      ...stored,
      question: row.question,
      answer: row.answer,
      refusalKind: row.refusalKind ?? null,
      focusReportId: row.focusReportId ?? null,
    });
    if (!("conflict" in saved)) {
      if (payment.prepaid && !payment.limited && chargeable) {
        paidQuestion(ticket, row.question).drop();
      } else if (charged && ticket.questionId) {
        paidQuestion(ticket, row.question).keep(ticket.pendingSave.canKeep, row.userId);
      }
      const item = response(saved);
      if (ticket.clears.length > 0 && ticket.questionId) {
        ticket.saved = item;
        keepClearedAnswer(ticket);
      }
      return item;
    }
    const existing = matchingQuestion(saved.conflict, row.profileId, row.question, kept);
    if (!existing) {
      return store(
        ticket,
        { ...row, id: nextQuestionId(row.userId, row.id) },
        payment,
        kept,
        onFailure,
      );
    }
    if (row.usage) {
      recordLostCall(row.userId);
      await recordUsage(row.userId, { ...reportUsage(), narrative: row.usage });
    }
    return ticket.clears.length > 0 && saved.conflict?.clearedAt ? response(existing) : existing;
  } catch (error) {
    const deleted = error instanceof AppError && error.status === 401;
    const code = (error as { cause?: { code?: string } }).cause?.code ?? "unknown";
    if (!deleted && code === "23503" && row.focusReportId) {
      return store(ticket, { ...row, focusReportId: null }, payment, kept, onFailure);
    }
    if (!deleted) log.error(`assistant insert failed code=${code}`);
    if (deleted || code === "23503") {
      await repo
        .insertClearedQuestion(row.usage ? { ...row, id: randomUUID() } : row)
        .catch(() => log.error("assistant usage insert failed"));
      onFailure?.(row.id, true);
      if (deleted) throw error;
      throw new AppError(404, "We could not find this profile");
    }
    if (row.model) recordClaudeFailure(row.userId);
    onFailure?.(row.id, false);
    if (row.usage) {
      await recordUsage(row.userId, { ...reportUsage(), narrative: row.usage });
    }
    throw new AppError(500, "We could not save this question. Try again.");
  }
}

function logQuestion(
  id: string,
  outcome: string,
  rules: string[],
  usage: StepUsage | null,
  started: number,
) {
  log.info(
    `assistant question=${id} outcome=${outcome} rules=${rules.join(",") || "none"} input_tokens=${usage?.inputTokens ?? 0} cached_tokens=${usage?.cachedInputTokens ?? 0} cache_write_tokens=${usage?.cacheWriteTokens ?? 0} output_tokens=${usage?.outputTokens ?? 0} cents=${(usage ? stepCostCents(usage) : 0).toFixed(4)} ms=${Date.now() - started}`,
  );
}

/** ponytail: Counts live in this process, so move them to Postgres before running multiple API instances. */
function recentAsks(userId: string) {
  return (askedAt.get(userId) ?? []).filter((at) => at > Date.now() - minuteMs);
}

function recentLostCalls(userId: string) {
  const calls = lostCalls.get(userId);
  if (!calls) return [];
  const recent = calls.filter(({ at, stored }) => !stored && at > Date.now() - dayMs);
  if (!recent.length) lostCalls.delete(userId);
  else if (recent.length !== calls.length) lostCalls.set(userId, recent);
  return recent;
}

function recordLostCall(userId: string) {
  const call = { at: Date.now(), stored: false };
  lostCalls.set(userId, [...recentLostCalls(userId), call]);
  setTimeout(recentLostCalls, dayMs, userId).unref();
  return () => {
    call.stored = true;
  };
}

function recordAsk(userId: string) {
  const at = Date.now();
  askedAt.set(userId, [...recentAsks(userId), at]);
  return at;
}

function releaseAsk(userId: string, at: number) {
  const asks = askedAt.get(userId) ?? [];
  const index = asks.indexOf(at);
  if (index >= 0) asks.splice(index, 1);
}

function unwrap<T>(result: PromiseSettledResult<T>) {
  if (result.status === "rejected") throw result.reason;
  return result.value;
}

async function isAssistantOverBudget(userId: string) {
  return (await isOverBudget()) || isAtMonthlyCostLimit(userId);
}

/** Reserve before awaiting to block concurrent bursts and release refusals so repeated 402s never become 429s. */
async function assertCanAsk(userId: string, mayHaveAnswer: boolean, prepaid: boolean) {
  if (recentAsks(userId).length >= questionsPerMinute) throw new AppError(429, minuteLimitCopy);
  const at = recordAsk(userId);
  const [daily, budget, quota] = await Promise.allSettled([
    repo.countQuestionsToday(userId),
    isAssistantOverBudget(userId),
    prepaid ? undefined : assertQuestionLeft(userId),
  ]);
  const check = (kind: "initial" | "kept" | "paid") => {
    try {
      const stored = unwrap(daily);
      if (stored >= questionsPerDay) {
        if (kind === "kept") return { prepaid, limited: false };
        throw new AppError(429, dailyCapCopy);
      }
      const limited = unwrap(budget);
      if ((limited && kind !== "kept") || atClaudeFailureLimit(userId)) {
        throw new AppError(503, unavailableCopy);
      }
      unwrap(quota);
      if (kind === "paid" && stored + recentLostCalls(userId).length >= questionsPerDay) {
        throw new AppError(429, dailyCapCopy);
      }
      return { prepaid, limited };
    } catch (error) {
      releaseAsk(userId, at);
      throw error;
    }
  };
  if (!mayHaveAnswer) check("initial");
  return check;
}

type SharedSave = Promise<{
  row: StoredQuestion;
  ownerId?: string;
  replay?: ReturnType<typeof pendingRequest>;
}>;

type Recovery = {
  id: string;
  requestOrder: number;
  saving?: SharedSave;
  delivered?: number;
  release?: () => void;
  contextKey: string;
  promptKey: string;
  written?: Awaited<ReturnType<typeof writeAnswer>>;
};

let sequence = 0;
const maxReplayIds = 1024;
const replayIds = new Map<string, string>();

type QuestionTicket = {
  userId: string;
  profileId: string;
  questionId?: string;
  requestedReportId?: string;
  clears: Promise<boolean>[];
  onClear?: () => void;
  saved?: StoredQuestion;
  pendingSave: ReturnType<typeof pendingRequest>;
  dependencies: string[];
};
const running = new Set<QuestionTicket>();
const inFlight = new Map<
  string,
  { ticket: QuestionTicket; request: ReturnType<typeof runQuestion> }
>();

function clearedAnswer(
  { userId, profileId, questionId, pendingSave }: QuestionTicket,
  question: string,
  save = pendingSave,
) {
  return save<StoredQuestion>("cleared", userId, profileId, questionId, question);
}

/**
 * A report deletion can purge the answer, so allow one free retry.
 *
 * @remarks
 * The one-use marker stays in memory for up to one hour on one API process.
 */
function paidQuestion(ticket: QuestionTicket, question: string) {
  const { userId, profileId, questionId, requestedReportId, pendingSave } = ticket;
  return pendingSave<typeof pendingSave.canKeep>(
    "paid",
    userId,
    profileId,
    questionId,
    question,
    requestedReportId,
  );
}

function keepClearedAnswer(ticket: QuestionTicket, save?: ReturnType<typeof pendingRequest>) {
  const { saved, userId, profileId, dependencies, pendingSave } = ticket;
  if (!saved || !pendingSave.canKeep([userId, ...dependencies])) return;
  const target = clearedAnswer(ticket, saved.question, save ?? pendingRequest());
  target.keep(saved, userId, ...dependencies, `chat:${profileId}`);
}

export function askQuestion(userId: string, profileId: string, body: AskQuestionInput) {
  const key =
    body.questionId && JSON.stringify([userId, profileId, body.questionId, body.question]);
  const active = key && inFlight.get(key);
  if (active) return responseForCaller(active.ticket, active.request);
  const ticket: QuestionTicket = {
    userId,
    profileId,
    questionId: body.questionId,
    requestedReportId: body.reportId,
    clears: [],
    pendingSave: pendingRequest(),
    dependencies: [profileId, `reports:${profileId}`],
  };
  const request = runQuestion(ticket, body, key);
  if (key) inFlight.set(key, { ticket, request });
  return responseForCaller(ticket, request);
}

async function responseForCaller(ticket: QuestionTicket, request: ReturnType<typeof runQuestion>) {
  const joinedAt = ticket.clears.length;
  const item = await request;
  const cleared =
    item.refusalKind !== "emergency" &&
    (await Promise.all(ticket.clears.slice(joinedAt))).includes(true);
  return { ...item, cleared: cleared || undefined };
}

async function runQuestion(ticket: QuestionTicket, body: AskQuestionInput, key?: string) {
  running.add(ticket);
  try {
    return await answerQuestion(ticket, body);
  } finally {
    running.delete(ticket);
    if (key) inFlight.delete(key);
  }
}

/** Gate first so emergencies always get their copy but still count toward both rate limits. */
async function answerQuestion(ticket: QuestionTicket, body: AskQuestionInput) {
  const { userId, profileId, pendingSave } = ticket;
  const pending = () =>
    pendingSave<Recovery>("assistant", userId, profileId, body.reportId ?? null, body.question);
  let clearing: ReturnType<typeof pending> | undefined;
  let waiting: { contextKey: string; saving: SharedSave } | undefined;
  ticket.onClear = () => {
    clearing = pending();
    const entry = clearing.value;
    if (entry?.saving) waiting = { contextKey: entry.contextKey, saving: entry.saving };
  };
  const requestOrder = ++sequence;
  const started = Date.now();
  await getOwnedProfile(userId, profileId);
  const [consent, report] = await Promise.allSettled([
    isReviewRequired() ? hasConsent(userId, "assistant_review") : true,
    body.reportId ? repo.isProfileReport(profileId, body.reportId) : false,
  ]);
  if (!unwrap(consent)) throw new AppError(403, reviewConsentCopy);
  const { questionId } = body;
  if (questionId) {
    const cleared = clearedAnswer(ticket, body.question).value;
    if (cleared) return withChip(userId, cleared);
  }
  const key = JSON.stringify([userId, questionId]);
  const match = async (id: string) =>
    matchingQuestion(await repo.findQuestion(userId, id), profileId, body.question);
  const lookup = async (start: string) => {
    const remembered = replayIds.get(key);
    if (remembered) {
      const replay = await match(remembered);
      if (replay) return { id: remembered, replay };
    }
    for (let id = start; ; id = nextQuestionId(userId, id)) {
      if (!(await repo.findQuestionId(id))) return { id, replay: undefined };
      const replay = await match(id);
      if (replay) return { id, replay };
    }
  };
  let asked = questionId ? await lookup(questionId) : undefined;
  const deliver = async (row: StoredQuestion, entry?: Recovery) => {
    const current = pending().value;
    if (!entry && current?.id === row.id) entry = current;
    if (!entry) return withChip(userId, row);
    entry.id = row.id;
    entry.release?.();
    entry.written = undefined;
    try {
      const item = await withChip(userId, row);
      entry.delivered ??= ++sequence;
      if (ticket.clears.length === 0 && questionId && row.id !== questionId) {
        replayIds.delete(key);
        replayIds.set(key, row.id);
        if (replayIds.size > maxReplayIds) replayIds.delete(replayIds.keys().next().value!);
      }
      return item;
    } finally {
      entry.saving = undefined;
    }
  };
  if (asked?.replay) return deliver(asked.replay);
  const focusFound = unwrap(report);
  const base = {
    userId,
    profileId,
    focusReportId: focusFound ? (body.reportId ?? null) : null,
    question: body.question,
  };

  const gated = gateQuestion(body.question);
  if (!gated && body.reportId && !focusFound) {
    throw new AppError(404, "We could not find this report");
  }
  if (gated) {
    recordAsk(userId);
    const row = await store(ticket, {
      ...base,
      id: asked?.id ?? randomUUID(),
      answer: { sentences: [] },
      refusalKind: gated,
    });
    logQuestion(row.id, `gate:${gated}`, [], null, started);
    return withChip(userId, row);
  }
  const marker = questionId ? paidQuestion(ticket, body.question).value : undefined;
  const prepaid = marker?.([`reports:${profileId}`]) === false;
  const check = await assertCanAsk(userId, Boolean(waiting || pending().value), prepaid);

  const [profile, questions] = await Promise.allSettled([
    repo.findSnapshot(profileId),
    repo.listQuestions(userId, profileId, historyRows),
  ]);
  if (
    profile.status === "rejected" ||
    !profile.value?.reports.length ||
    questions.status === "rejected"
  ) {
    check("initial");
  }
  const stored = unwrap(profile);
  if (!stored) throw new AppError(404, "We could not find this profile");
  const snapshot = withAge(stored, new Date().toISOString().slice(0, 10));
  ticket.dependencies.push(...snapshot.episodes.map((episode) => episode.id));
  if (snapshot.reports.length === 0) {
    const row = await store(ticket, {
      ...base,
      id: asked?.id ?? randomUUID(),
      answer: { sentences: [] },
      refusalKind: "not_in_data",
    });
    logQuestion(row.id, "empty:not_in_data", [], null, started);
    return withChip(userId, row);
  }
  const done = new Set(snapshot.reports.map(({ id }) => id));
  const missing = new Set<string>();
  for (const { earlierReportId, laterReportId, state } of snapshot.links) {
    if (state !== "dismissed" && done.has(earlierReportId) && !done.has(laterReportId)) {
      missing.add(laterReportId);
    }
  }
  const context = buildContext({
    ...snapshot,
    episodes: await Promise.all(
      snapshot.episodes.map(async ({ hasSummary, ...episode }) => ({
        ...episode,
        summary: hasSummary ? await currentEpisodeSummary(userId, episode.id) : null,
      })),
    ),
    linkedVisits: missing.size ? await findVisits([...missing]) : undefined,
    findings: snapshot.findings.map(hedgeStoredFinding),
  });
  const number = new Map(
    [...context.refs].flatMap(([ref, { cite }]) =>
      cite.kind === "report" && cite.reportId ? [[cite.reportId, ref] as const] : [],
    ),
  );
  const focus = body.reportId ? number.get(body.reportId) : undefined;
  const recent = unwrap(questions);
  const history = recent
    .filter(({ refusalKind, flaggedAt }) => refusalKind !== "emergency" && flaggedAt === null)
    .slice(0, historyPairs);
  const ask = askText(body.question, history, focus);

  const usage = stepUsage(env.ANTHROPIC_ASSISTANT_MODEL);
  const contextKey = createHash("sha256")
    .update(JSON.stringify([usage.model, answerSystem, context.text, [...context.refs]]))
    .digest("hex");
  const promptKey = createHash("sha256").update(ask).digest("hex");
  if (asked) {
    asked = await lookup(asked.id);
    if (asked.replay) return deliver(asked.replay);
  }
  const join = async (saving: SharedSave, entry?: Recovery) => {
    const { row, ownerId, replay } = await saving;
    if (ticket.clears.length > 0 && questionId) {
      const owner = { ...ticket, questionId: ownerId };
      if (ownerId ? clearedAnswer(owner, row.question).value === row : replay) {
        ticket.saved = row;
        keepClearedAnswer(ticket, replay);
      }
    }
    return entry ? deliver(row, entry) : withChip(userId, row);
  };
  let kept: Recovery | undefined;
  for (;;) {
    if (ticket.clears.length > 0) {
      if (waiting?.contextKey === contextKey) return join(waiting.saving);
      const entry = clearing?.value;
      if (entry?.contextKey === contextKey) {
        if (entry.saving) return join(entry.saving, entry);
        if (entry.promptKey === promptKey && entry.written) kept = entry;
      }
      break;
    }
    const entry = pending().value;
    if (!entry) break;
    if (entry.contextKey !== contextKey) {
      if (recent.some(({ id }) => id === entry.id)) entry.release?.();
      break;
    }
    const delivered = entry.delivered;
    if (delivered !== undefined && delivered < requestOrder) break;
    if (entry.saving) return join(entry.saving, entry);
    const row = await match(entry.id);
    if (ticket.clears.length > 0 || pending().value !== entry) continue;
    if (entry.saving || entry.delivered !== delivered) continue;
    if (row) return deliver(row, entry);
    if (entry.promptKey === promptKey && entry.written) kept = entry;
    break;
  }
  const id = kept?.id ?? asked?.id ?? randomUUID();
  let written = kept?.written;
  const payment = check(written ? "kept" : "paid");
  let failure: string | undefined;
  try {
    written ??= await writeAnswer(context, ask, usage);
  } catch (error) {
    failure = error instanceof Anthropic.APIError ? String(error.status) : (error as Error).name;
  }
  const input = written?.input;
  const rules = written?.problems.map(({ rule }) => rule) ?? [];
  const refusalKind: AssistantRefusalKind | null = !input
    ? "fallback"
    : input.kind === "refuse"
      ? (input.refuseKind ?? "fallback")
      : null;
  const answer = input ? toAnswer(input, context) : { sentences: [] };
  const saveFailed = (failedId: string, cleared: boolean) => {
    const retry = pending();
    if (kept) {
      kept.id = failedId;
      kept.saving = undefined;
    }
    if (cleared) {
      kept?.release?.();
      if (retry.value === kept) retry.drop();
      return;
    }
    if (kept) return;
    const { inputTokens, outputTokens, cachedInputTokens, cacheWriteTokens } = usage;
    const paid =
      inputTokens || outputTokens || cachedInputTokens || cacheWriteTokens || usage.unrecordedCalls;
    const release = paid ? recordLostCall(userId) : undefined;
    const current = retry.value;
    if (ticket.clears.length > 0 || (!written && !paid)) return;
    if (current) {
      if (current.saving || (current.written && !written)) return;
      const tied = Boolean(current.written) === Boolean(written);
      if (tied && current.requestOrder > requestOrder) return;
    }
    const dependencies = [...ticket.dependencies, `chat:${profileId}`];
    if (!pendingSave.canKeep([userId, ...dependencies])) return;
    retry.drop();
    retry.keep(
      { id: failedId, requestOrder, contextKey, promptKey, written, release },
      userId,
      ...dependencies,
    );
  };
  const save = () =>
    store(
      ticket,
      {
        ...base,
        id,
        answer,
        refusalKind,
        rules,
        model: usage.model,
        ...(kept ? { costCents: 0 } : { usage, costCents: stepCostCents(usage) }),
      },
      payment,
      Boolean(kept),
      saveFailed,
    );
  const saveKept = async () => {
    const row = await save();
    const replay =
      ticket.clears.length > 0 &&
      !questionId &&
      pendingSave.canKeep([userId, ...ticket.dependencies])
        ? pendingRequest()
        : undefined;
    return { row, ownerId: questionId, replay };
  };
  const row = kept ? (await (kept.saving ??= saveKept())).row : await save();
  const outcome = failure
    ? `error:${failure}`
    : !input
      ? "fallback"
      : refusalKind
        ? `refuse:${refusalKind}`
        : "answer";
  logQuestion(row.id, outcome, rules, usage, started);
  return kept ? deliver(row, kept) : withChip(userId, row);
}

export async function listQuestions(userId: string, profileId: string) {
  await getOwnedProfile(userId, profileId);
  return withChips(userId, (await repo.listQuestions(userId, profileId, chatLimit)).map(toItem));
}

export async function clearQuestions(userId: string, profileId: string) {
  await getOwnedProfile(userId, profileId);
  const marked = [...running].filter(
    (ticket) => ticket.userId === userId && ticket.profileId === profileId,
  );
  for (const ticket of marked) {
    ticket.onClear?.();
    ticket.onClear = undefined;
  }
  const clearing = repo.clearQuestions(userId, profileId);
  const outcome = clearing.then(
    () => true,
    () => false,
  );
  for (const ticket of marked) ticket.clears.push(outcome);
  await clearing;
  const replays = marked.filter(
    (ticket) => ticket.saved && clearedAnswer(ticket, ticket.saved.question).value === ticket.saved,
  );
  purgePendingSaves(`chat:${profileId}`);
  for (const ticket of replays) keepClearedAnswer(ticket);
}

/** Keep only the flag time to avoid collecting reasons. */
export async function flagQuestion(userId: string, id: string) {
  const row = await repo.flagQuestion(userId, id);
  if (!row) throw new AppError(404, "We could not find this question");
  return withChip(userId, row);
}

export function isReviewRequired() {
  return env.ASSISTANT_ENABLED && env.ASSISTANT_REVIEW;
}

/** Resolve citations as each owner to isolate accounts and omit owner IDs from review items. */
export async function loadReviewDay(
  day: string,
  sampled: (row: { id: string; refusalKind: string | null; flagged: boolean }) => boolean,
) {
  const rows = (await repo.listReviewDay(day)).filter((row) =>
    sampled({ id: row.id, refusalKind: row.refusalKind, flagged: row.flaggedAt !== null }),
  );
  return Promise.all(
    rows.map(async ({ userId, ...row }) => {
      const [item] = await withChips(userId, [toItem({ ...row, focusReportId: null })]);
      const values = item!.sentences
        .flatMap(({ cites }) => cites)
        .filter((cite) => cite.kind === "value" && cite.reportId && cite.target && !cite.deleted);
      const facts = await repo.findMarkerFacts(
        userId,
        values.map((cite) => ({ reportId: cite.reportId!, markerKey: cite.target! })),
      );
      return {
        ...item!,
        verdict: row.verdict,
        facts: facts.filter((fact) =>
          values.some((cite) => cite.reportId === fact.reportId && cite.target === fact.markerKey),
        ),
      };
    }),
  );
}

export function storeReview(questionId: string, verdict: AssistantReviewVerdict) {
  return repo.upsertReview(questionId, verdict);
}

export function countReviews() {
  return repo.countReviews();
}
