import repeat from "@mediwise/engine/fixtures/repeat-study.json" with { type: "json" };
import type { AssistantCite } from "@mediwise/shared";
import { Hono } from "hono";
import { beforeEach, expect, onTestFinished, test, vi } from "vitest";

import { AppError } from "../../common/errors.js";
import { handleError } from "../../common/problem.js";
import type { AuthEnv } from "../../middleware/auth.js";
import { log } from "../../middleware/logger.js";
import { dailyCapCopy, questionsPerDay, unavailableCopy } from "./assistant.copy.js";
import type { insertQuestion, StoredSnapshot } from "./assistant.repo.js";

const ids = vi.hoisted(() => ({
  report: "e1000000-0000-4000-8000-000000000001",
  otherReport: "e1000000-0000-4000-8000-000000000002",
  study: "51000000-0000-4000-8000-000000000001",
  finding: "f1000000-0000-4000-8000-000000000001",
  scanLink: "f1000000-0000-4000-8000-000000000002",
  followUp: "f2000000-0000-4000-8000-000000000001",
  episode: "e2000000-0000-4000-8000-000000000001",
}));

const store = vi.hoisted(() => {
  const owned = {
    reports: [
      {
        id: ids.report,
        title: "Blood panel",
        labName: "Sunrise Diagnostics",
        date: "2026-08-04",
        patterns: [{ key: "b12_deficiency" }],
      },
    ],
    studies: [
      {
        id: ids.study,
        reportId: ids.report,
        kind: "ultrasound",
        bodyRegion: "Abdomen",
        performedAt: "2026-08-06",
        labName: "Lakeview Imaging Centre",
      },
    ],
    findings: [
      {
        id: ids.finding,
        reportId: ids.report,
        kind: "change",
        title: "HbA1c is in the watch range",
      },
      { id: ids.scanLink, reportId: ids.report, kind: "link", title: "Kidney stone on the scan" },
    ],
    followUps: [{ id: ids.followUp, reportId: ids.report, title: "Retest HbA1c" }],
    episodes: [{ id: ids.episode, name: "Thyroid workup", startedOn: "2026-08-01" }],
  };
  const empty = { reports: [], studies: [], findings: [], followUps: [], episodes: [] };
  return {
    create: vi.fn<(request: { messages: { content: { text: string }[] }[] }) => Promise<unknown>>(),
    day: [] as Record<string, unknown>[],
    facts: [] as Record<string, unknown>[],
    reviews: [] as { questionId: string; verdict: string }[],
    findVisits: vi.fn(),
    findProfileById: vi.fn(),
    findOwnedEpisode: vi.fn(),
    listEpisodeReports: vi.fn(),
    saveSummary: vi.fn(),
    isOverBudget: vi.fn(),
    recordUsage: vi.fn(),
    assertQuestionLeft: vi.fn(),
    questionsLeftOf: vi.fn(() => 1),
    repo: {
      countQuestionsToday: vi.fn(),
      findQuestion: vi.fn(),
      findQuestionId: vi.fn(),
      isProfileReport: vi.fn(),
      findSnapshot: vi.fn<() => Promise<StoredSnapshot>>(),
      listQuestions: vi.fn(),
      clearQuestions: vi.fn(),
      insertQuestion: vi.fn(),
      insertClearedQuestion: vi.fn(),
      findCiteRows: vi.fn(async (userId: string) => (userId === "alice" ? owned : empty)),
      listReviewDay: async () => store.day,
      findMarkerFacts: vi.fn(async () => store.facts),
      upsertReview: async (questionId: string, verdict: string) => {
        store.reviews.push({ questionId, verdict });
      },
      countReviews: async () => [{ verdict: "pass", total: store.reviews.length }],
    },
  };
});

vi.mock("./assistant.repo.js", () => store.repo);
vi.mock("../findings/findings.repo.js", () => ({
  findVisits: store.findVisits,
  findVisit: async () => ({ visit: repeat.earlier }),
}));
vi.mock("../episodes/episodes.repo.js", () => ({
  findOwnedEpisode: store.findOwnedEpisode,
  listEpisodeReports: store.listEpisodeReports,
  saveSummary: store.saveSummary,
}));
vi.mock("../spend/spend.repo.js", () => ({
  listJobsThisMonth: async () => [],
  listQuestionsThisMonth: async () => [],
  countDraftsLastDay: async () => 0,
  insertLostUsage: async () => {},
}));
vi.mock("../../lib/anthropic.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../lib/anthropic.js")>()),
  anthropic: { messages: { create: store.create } },
}));
vi.mock("../spend/index.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../spend/index.js")>()),
  isOverBudget: store.isOverBudget,
  recordUsage: store.recordUsage,
  stepCostCents: () => 0,
}));
vi.mock("../credits/index.js", () => ({
  assertQuestionLeft: store.assertQuestionLeft,
  questionsLeftOf: store.questionsLeftOf,
}));

vi.mock("../profiles/profiles.repo.js", () => ({
  findProfileById: store.findProfileById,
}));

const { purgePendingSaves } = await import("../spend/index.js");
const {
  askQuestion,
  clearQuestions,
  countReviews,
  listQuestions,
  loadReviewDay,
  storeReview,
  withAge,
} = await import("./assistant.service.js");

function question(id: string, userId: string, cites: AssistantCite[], extra = {}) {
  return {
    id,
    userId,
    question: "Which report?",
    answer: { sentences: [{ text: "Cited.", cites }] },
    refusalKind: null,
    flaggedAt: null,
    createdAt: new Date("2026-10-13T10:00:00Z"),
    verdict: null,
    ...extra,
  };
}

beforeEach(() => {
  store.day = [];
  store.facts = [];
  store.reviews = [];
  vi.clearAllMocks();
  store.findProfileById.mockResolvedValue({ id: "profile" });
  store.repo.countQuestionsToday.mockResolvedValue(0);
  store.isOverBudget.mockResolvedValue(false);
  store.assertQuestionLeft.mockResolvedValue(undefined);
  store.repo.listQuestions.mockResolvedValue([]);
});

function storedSnapshot(): StoredSnapshot {
  return {
    person: { dateOfBirth: null, sex: "female", ancestry: "south_asian" },
    reports: [
      {
        id: ids.report,
        date: "2026-08-04",
        createdAt: new Date("2026-08-05T00:00:00Z"),
        labName: null,
        score: null,
        tier: null,
        coverage: null,
        verdict: null,
        patterns: [],
        episodeId: null,
      },
    ],
    findings: [
      {
        id: ids.scanLink,
        reportId: ids.report,
        kind: "link",
        severity: "watch",
        title: "Fatty liver on the scan",
        body: "Read the results.",
        citedKeys: [],
        citedStudyIds: [],
        rank: 0,
      },
    ],
    markers: [],
    studies: [],
    followUps: [],
    links: [],
    episodes: [],
  };
}

test("Claude receives the current scan link title and the original body with the catalog note", async () => {
  store.repo.findSnapshot.mockResolvedValueOnce(storedSnapshot());
  store.create.mockRejectedValueOnce(new Error("offline"));
  store.repo.insertQuestion.mockResolvedValueOnce(question("q1", "alice", []));

  await askQuestion("alice", "profile", { question: "What does my report say?" });

  const context = store.create.mock.calls[0]?.[0].messages[0]?.content[0]?.text;
  expect(context).toContain(
    "Scan report mentions a fatty liver. Read the results. " +
      "The scan report mentions a fatty liver. Read the scan report to see what it says.",
  );
  expect(context).not.toContain("Fatty liver on the scan");
});

test("Claude receives the settlement from a linked report being read again", async () => {
  const data = storedSnapshot();
  const study = repeat.earlier.studies[0]!;
  data.studies = [
    {
      ...study,
      reportId: ids.report,
      pageIndex: 0,
      performedAt: repeat.earlier.date,
      labName: repeat.earlier.labName,
      findingsText: null,
    },
  ];
  data.reports[0]!.date = repeat.earlier.date;
  data.findings = [
    {
      ...data.findings[0]!,
      kind: "study_alert",
      title: "The ultrasound shows a mass",
      citedStudyIds: [study.id],
    },
  ];
  data.links = [
    {
      id: ids.scanLink,
      earlierReportId: ids.report,
      laterReportId: ids.otherReport,
      kind: "repeat",
      state: "confirmed",
    },
  ];
  store.repo.findSnapshot.mockResolvedValueOnce(data);
  const row = { profileId: "profile", createdAt: new Date(repeat.later.date), visit: repeat.later };
  store.findVisits.mockImplementationOnce(async (reportIds: string[]) =>
    reportIds.includes(ids.otherReport) ? new Map([[ids.otherReport, row]]) : new Map(),
  );
  store.create.mockRejectedValueOnce(new Error("offline"));
  store.repo.insertQuestion.mockResolvedValueOnce(question("q2", "alice", []));

  await askQuestion("alice", "profile", { question: "What does my report say?" });

  const context = store.create.mock.calls[0]?.[0].messages[0]?.content[0]?.text;
  expect(context).toContain('Later line as printed: "No adnexal mass is seen."');
  expect(context).not.toContain("The ultrasound shows a mass");
});

test("a citation to an old scan link displays the current title", async () => {
  store.day = [
    question("q1", "alice", [{ kind: "finding", reportId: ids.report, target: ids.scanLink }]),
  ];
  const [item] = await loadReviewDay("2026-10-13", () => true);
  expect(item?.sentences[0]?.cites[0]).toMatchObject({
    target: ids.scanLink,
    label: "Scan report mentions a kidney stone",
    deleted: false,
  });
});

test("every cite kind gets the label, lab and date its chip shows", async () => {
  store.day = [
    question("q1", "alice", [
      { kind: "value", reportId: ids.report, target: "hba1c" },
      { kind: "catalog", reportId: null, target: "not_a_marker" },
      { kind: "study", reportId: ids.report, target: ids.study },
      { kind: "study", reportId: ids.report, target: "missing" },
      { kind: "finding", reportId: ids.report, target: ids.finding },
      { kind: "finding", reportId: ids.report, target: "missing" },
      { kind: "follow_up", reportId: ids.report, target: ids.followUp },
      { kind: "pattern", reportId: ids.report, target: "b12_deficiency" },
      { kind: "pattern", reportId: ids.report, target: "unknown_pattern" },
      { kind: "episode", reportId: null, target: ids.episode },
      { kind: "episode", reportId: null, target: "missing" },
      { kind: "link", reportId: ids.report, target: ids.otherReport },
      { kind: "report", reportId: ids.report, target: null },
    ]),
  ];

  const [item] = await loadReviewDay("2026-10-13", () => true);

  const shown = { labName: "Sunrise Diagnostics", date: "2026-08-04", deleted: false };
  expect(item!.sentences[0]!.cites).toMatchObject([
    { label: "HbA1c", ...shown },
    { label: "not_a_marker", labName: null, date: null, deleted: false },
    { label: "ultrasound, Abdomen", labName: "Lakeview Imaging Centre", date: "2026-08-06" },
    { label: "Blood panel", ...shown },
    { label: "HbA1c is in the watch range", ...shown },
    { label: "Blood panel", ...shown },
    { label: "Retest HbA1c", ...shown },
    { label: "B12 deficiency pattern", ...shown },
    { label: "Blood panel", ...shown },
    { label: "Thyroid workup", date: "2026-08-01", deleted: false },
    { label: null, labName: null, date: null, deleted: true },
    { label: null, ...shown },
    { label: "Blood panel", ...shown },
  ]);
  expect(store.repo.findCiteRows).toHaveBeenCalledWith("alice", {
    reports: [ids.report],
    studies: [ids.study, "missing"],
    findings: [ids.finding, "missing"],
    followUps: [ids.followUp],
    episodes: [ids.episode, "missing"],
  });
});

test("the review day keeps only sampled questions and resolves each as its own owner", async () => {
  store.day = [
    question("kept", "alice", [{ kind: "value", reportId: ids.report, target: "hba1c" }], {
      verdict: "minor",
    }),
    question("stranger", "bob", [{ kind: "value", reportId: ids.report, target: "hba1c" }]),
    question("left-out", "alice", [], { refusalKind: "fallback", flaggedAt: new Date() }),
  ];
  const sampled = vi.fn(({ id }: { id: string }) => id !== "left-out");

  const day = await loadReviewDay("2026-10-13", sampled);

  expect(sampled).toHaveBeenCalledWith({ id: "left-out", refusalKind: "fallback", flagged: true });
  expect(day.map(({ id, verdict }) => ({ id, verdict }))).toEqual([
    { id: "kept", verdict: "minor" },
    { id: "stranger", verdict: null },
  ]);
  expect(day[1]!.sentences[0]!.cites[0]).toMatchObject({ label: null, deleted: true });
  expect(JSON.stringify(day)).not.toContain("alice");
  expect(store.repo.findMarkerFacts).toHaveBeenCalledWith("alice", [
    { reportId: ids.report, markerKey: "hba1c" },
  ]);
  expect(store.repo.findMarkerFacts).toHaveBeenCalledWith("bob", []);
});

test("the review day shows only the stored values that a value cite of the item names", async () => {
  store.day = [question("q1", "alice", [{ kind: "value", reportId: ids.report, target: "hba1c" }])];
  store.facts = [
    { reportId: ids.report, markerKey: "hba1c", value: 5.9 },
    { reportId: ids.report, markerKey: "ldl", value: 140 },
    { reportId: ids.otherReport, markerKey: "hba1c", value: 6.4 },
  ];

  const [item] = await loadReviewDay("2026-10-13", () => true);

  expect(item!.facts).toEqual([{ reportId: ids.report, markerKey: "hba1c", value: 5.9 }]);
});

test("a stored verdict is counted in the review tally", async () => {
  await storeReview("q1", "pass");

  expect(store.reviews).toEqual([{ questionId: "q1", verdict: "pass" }]);
  expect(await countReviews()).toEqual([{ verdict: "pass", total: 1 }]);
});

test("a pattern chip keeps its target only when its report holds that pattern, so it never links to a missing fold", async () => {
  store.day = [
    question("q1", "alice", [
      { kind: "pattern", reportId: ids.report, target: "b12_deficiency" },
      { kind: "pattern", reportId: ids.report, target: "prediabetes" },
    ]),
  ];

  const [item] = await loadReviewDay("2026-10-13", () => true);

  expect(item!.sentences[0]!.cites).toMatchObject([
    { target: "b12_deficiency", label: "B12 deficiency pattern" },
    { target: null, label: "Prediabetes range" },
  ]);
});

test.each([
  ["1984-03-02", "2026-03-01", 41],
  ["1984-03-02", "2026-03-02", 42],
  [null, "2026-03-02", null],
])(
  "a snapshot with date of birth %s on %s carries age %s and no date of birth",
  (dateOfBirth, today, ageYears) => {
    const stored = {
      person: { dateOfBirth, sex: "female", ancestry: "south_asian" },
      reports: [],
      markers: [],
      studies: [],
      findings: [],
      followUps: [],
      links: [],
      episodes: [],
    };

    const snapshot = withAge(stored, today);

    expect(snapshot.person).toEqual({ ageYears, sex: "female", ancestry: "south_asian" });
    expect(JSON.stringify(snapshot)).not.toContain("1984");
  },
);

test("A failed usage insert preserves the account deletion error and logs no question text.", async () => {
  const deleted = new AppError(401, "Unauthorized");
  store.repo.insertQuestion.mockRejectedValueOnce(deleted);
  store.repo.insertClearedQuestion.mockRejectedValueOnce(new Error("private question"));
  const error = vi.spyOn(log, "error").mockImplementation(() => {});
  try {
    await expect(askQuestion("alice", "profile", { question: "I have chest pain" })).rejects.toBe(
      deleted,
    );
    expect(store.repo.insertClearedQuestion).toHaveBeenCalledTimes(1);
    expect(error.mock.calls).toEqual([["assistant usage insert failed"]]);
  } finally {
    error.mockRestore();
  }
});

test.each([
  { today: questionsPerDay, status: 429, message: dailyCapCopy },
  { today: 0, status: 503, message: unavailableCopy },
])("a $status takes priority over a fast quota rejection", async (limit) => {
  const { today, status, message } = limit;
  store.repo.countQuestionsToday.mockImplementationOnce(async () => {
    await Promise.resolve();
    return today;
  });
  store.isOverBudget.mockResolvedValueOnce(true);
  store.assertQuestionLeft.mockRejectedValueOnce(
    new AppError(402, "You have no questions left. Buy credits to ask more questions."),
  );

  const result = askQuestion("limited", "profile", { question: "What was my HbA1c?" });
  await expect(result).rejects.toMatchObject({ status, message });
  expect(store.assertQuestionLeft).toHaveBeenCalledOnce();
  expect(store.repo.findSnapshot).not.toHaveBeenCalled();
  expect(store.repo.listQuestions).not.toHaveBeenCalled();
});

test("a gated question skips caps, quota, snapshot and history", async () => {
  store.repo.insertQuestion.mockResolvedValueOnce(
    question("gated", "alice", [], { refusalKind: "emergency", answer: { sentences: [] } }),
  );

  const item = await askQuestion("alice", "profile", { question: "I have chest pain" });

  expect(item.refusalKind).toBe("emergency");
  expect(store.repo.countQuestionsToday).not.toHaveBeenCalled();
  expect(store.isOverBudget).not.toHaveBeenCalled();
  expect(store.assertQuestionLeft).not.toHaveBeenCalled();
  expect(store.repo.findSnapshot).not.toHaveBeenCalled();
  expect(store.repo.listQuestions).not.toHaveBeenCalled();
});

function paidQuestions(userId: string, earlier = 0) {
  type Row = Parameters<typeof insertQuestion>[0];
  const rows = new Map<string, Omit<Row, "userId">>();
  const charges: boolean[] = [];
  const { repo } = store;
  repo.findSnapshot.mockResolvedValue(storedSnapshot());
  repo.findQuestion.mockImplementation(async (owner: string, id: string) =>
    owner === userId ? rows.get(id) : undefined,
  );
  repo.findQuestionId.mockImplementation(async (id: string) =>
    id === "A" || rows.has(id) ? { id } : undefined,
  );
  repo.insertQuestion.mockImplementation(
    async (row: Row, charge?: () => boolean, isCleared?: () => boolean) => {
      if (row.id === "A" || rows.has(row.id)) return { conflict: rows.get(row.id) };
      charges.push(charge?.() ?? false);
      const { id, question, answer, refusalKind, focusReportId } = row;
      const item = { id, question, answer, refusalKind, focusReportId, flaggedAt: null };
      const clearedAt = isCleared?.() ? new Date() : null;
      rows.set(id, { ...item, profileId: row.profileId, clearedAt });
      return item;
    },
  );
  repo.insertClearedQuestion.mockImplementation(async (row: Row) => {
    if (!rows.has(row.id)) charges.push(false);
  });
  repo.countQuestionsToday.mockImplementation(async () => earlier + charges.length);
  repo.clearQuestions.mockImplementation(async (owner: string, profile: string) => {
    for (const row of rows.values()) {
      if (owner === userId && profile === row.profileId) row.clearedAt = new Date();
    }
  });
  store.create.mockResolvedValue({
    usage: { input_tokens: 1, output_tokens: 1 },
    content: [
      {
        type: "tool_use",
        name: "answer_question",
        input: {
          kind: "answer",
          sentences: [{ text: "Your report is from 4 Aug 2026.", cites: ["R1"] }],
        },
      },
    ],
  });
  const ask = (questionId: string, question = "When was my report?") =>
    askQuestion(userId, "profile", { questionId, question });
  return { ask, rows, charges, count: () => repo.countQuestionsToday(userId) };
}

function waitingQuestion(userId: string) {
  const paid = paidQuestions(userId);
  const { rows } = paid;
  store.repo.listQuestions.mockImplementation(async () =>
    [...rows.values()].filter((row) => !row.clearedAt),
  );
  let start!: () => void;
  let release!: () => void;
  const entered = new Promise<void>((resolve) => {
    start = resolve;
  });
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const answer = store.create.getMockImplementation()!;
  store.create.mockImplementationOnce(async (request) => {
    start();
    await gate;
    return answer(request);
  });
  return { ...paid, entered, release };
}

test("clear chat leaves no question that was awaiting a model answer", async () => {
  const { rows, entered, release, ask } = waitingQuestion("owner");
  rows.set("old", {
    id: "old",
    profileId: "profile",
    question: "Which panel?",
    answer: { sentences: [] },
    refusalKind: "not_in_data",
  });
  const chat = () => listQuestions("owner", "profile");
  expect((await chat()).map((row) => row.id)).toEqual(["old"]);
  const question = "When was my report?";
  const pending = askQuestion("owner", "profile", { question });
  await Promise.race([entered, pending]);
  expect(store.create).toHaveBeenCalledTimes(1);
  await clearQuestions("owner", "profile");
  expect(await chat()).toEqual([]);
  release();
  const saved = await pending;
  expect(saved.question).toBe(question);
  expect(saved.sentences[0]?.text).toBe("Your report is from 4 Aug 2026.");
  expect(rows.get(saved.id)?.id).toBe(saved.id);
  expect((await chat()).map((row) => row.question)).toEqual([]);

  const next = await ask("next", "Which date is on my report?");
  expect((await chat()).map((row) => row.question)).toEqual([next.question]);
  expect(JSON.stringify(store.create.mock.calls[1])).not.toContain(question);
});

async function clearWhileWaiting(userId: string, snapshot?: StoredSnapshot) {
  const { ask, entered, release, charges } = waitingQuestion(userId);
  if (snapshot) store.repo.findSnapshot.mockResolvedValueOnce(snapshot);
  const retry = () => ask("same");
  const pending = retry();
  await entered;
  await clearQuestions(userId, "profile");
  release();
  return { pending, retry, charges };
}

test("a retry cannot read a cleared answer after the owner loses access", async () => {
  const { pending, retry } = await clearWhileWaiting("former-owner");
  await pending;
  store.findProfileById.mockResolvedValueOnce(undefined);
  await expect(retry()).rejects.toMatchObject({
    status: 404,
    message: "We could not find this profile",
  });
  expect(store.create).toHaveBeenCalledTimes(1);
});

test("purging pending saves removes the cleared answer from retries", async () => {
  const { pending, retry, charges } = await clearWhileWaiting("purged");
  const first = await pending;
  purgePendingSaves("purged");
  expect((await retry()).id).not.toBe(first.id);
  expect(store.create).toHaveBeenCalledTimes(2);
  expect(charges).toEqual([true, true]);
});

test.each([
  { event: "report", replay: false },
  { event: "episode", replay: false },
  { event: "profile", replay: false },
  { event: "chat", replay: false },
  { event: "other report", replay: true },
  { event: "other chat", replay: true },
])("deleting $event affects only related replays", async ({ event, replay }) => {
  const userId = `cleared-${event}`;
  const snapshot = storedSnapshot();
  snapshot.episodes.push({
    id: ids.episode,
    startedOn: "2026-06-01",
    endedOn: null,
    hasSummary: false,
  });
  const { pending, retry } = await clearWhileWaiting(userId, snapshot);
  const first = await pending;
  if (event === "report") purgePendingSaves(ids.report, "reports:profile");
  if (event === "episode") purgePendingSaves(ids.episode);
  if (event === "profile") purgePendingSaves("profile");
  if (event === "chat") await clearQuestions(userId, "profile");
  if (event === "other report") purgePendingSaves("other-report", "reports:other");
  if (event === "other chat") await clearQuestions(userId, "other");

  expect((await retry()).id === first.id).toBe(replay);
  expect(store.create).toHaveBeenCalledTimes(replay ? 1 : 2);
});

test.each([false, true])("a retry after deletion is free (empty quota %s)", async (empty) => {
  const userId = `waiting-delete-${empty}`;
  const { ask, entered, release, charges } = waitingQuestion(userId);
  const pending = ask("same");
  await entered;
  purgePendingSaves(ids.report, "reports:profile");
  await clearQuestions(userId, "profile");
  release();
  const first = await pending;
  if (empty)
    store.assertQuestionLeft.mockRejectedValue(
      new AppError(402, "You have no questions left. Buy credits to ask more questions."),
    );
  expect((await ask("same")).id).not.toBe(first.id);
  expect(store.create).toHaveBeenCalledTimes(2);
  expect(charges).toEqual([true, false]);
});

test("a completed question stays paid after clearing chat and deleting a report", async () => {
  const { ask, charges } = paidQuestions("completed");
  await ask("same");
  await clearQuestions("completed", "profile");
  purgePendingSaves(ids.report, "reports:profile");
  await ask("same");
  expect(charges).toEqual([true, false]);
});

test("a charged question covers only one cited retry across chat clears", async () => {
  const userId = "one-retry";
  const { ask, charges } = paidQuestions(userId);
  await ask("same");
  await clearQuestions(userId, "profile");
  await ask("same");
  await clearQuestions(userId, "profile");
  await ask("same");
  expect(charges).toEqual([true, false, true]);
});

test("a fallback leaves the next cited retry free after another chat clear", async () => {
  const userId = "retry-fallback";
  const { ask, charges } = paidQuestions(userId);
  await ask("same");
  await clearQuestions(userId, "profile");
  store.create.mockRejectedValueOnce(new Error("offline"));
  expect((await ask("same")).refusalKind).toBe("fallback");
  await clearQuestions(userId, "profile");
  expect((await ask("same")).sentences[0]?.cites).toHaveLength(1);
  expect(charges).toEqual([true, false, false]);
});

test("a different question with the same id costs a question after clearing chat", async () => {
  const { ask, charges } = paidQuestions("changed");
  await ask("same");
  await clearQuestions("changed", "profile");
  await ask("same", "Which date is on my report?");
  expect(charges).toEqual([true, true]);
});

test("dropping the requested report costs a question after clearing chat", async () => {
  const userId = "removed-focus";
  const { charges } = paidQuestions(userId);
  const body = { questionId: "same", question: "When was my report?" };
  store.repo.isProfileReport.mockResolvedValueOnce(true);
  await askQuestion(userId, "profile", { ...body, reportId: ids.report });
  await clearQuestions(userId, "profile");
  await askQuestion(userId, "profile", body);
  expect(charges).toEqual([true, true]);
});

test("a retry stays paid when the first insert lost its requested report", async () => {
  const userId = "lost-focus";
  const { charges } = paidQuestions(userId);
  const body = { questionId: "same", question: "When was my report?", reportId: ids.report };
  store.repo.isProfileReport.mockResolvedValueOnce(true).mockResolvedValueOnce(true);
  store.repo.insertQuestion.mockRejectedValueOnce({ cause: { code: "23503" } });
  const first = await askQuestion(userId, "profile", body);
  expect(first.focusReportId).toBeNull();
  await clearQuestions(userId, "profile");
  await askQuestion(userId, "profile", body);
  expect(charges).toEqual([true, false]);
});

test.each(["fallback", "lost quota"])("a retry costs a question after %s", async (reason) => {
  const { ask, charges } = paidQuestions(reason);
  if (reason === "fallback") store.create.mockRejectedValueOnce(new Error("offline"));
  else store.questionsLeftOf.mockReturnValueOnce(0);
  await ask("same");
  await clearQuestions(reason, "profile");
  await ask("same");
  expect(charges).toEqual([false, true]);
});

test("a retry after citation lookup fails reuses the cleared answer", async () => {
  store.repo.findCiteRows.mockRejectedValueOnce(new Error("Citation lookup failed"));
  const { pending, retry } = await clearWhileWaiting("chips");
  await expect(pending).rejects.toThrow("Citation lookup failed");
  const item = await retry();
  expect(item.id).toBe("same");
  expect(item.sentences[0]?.text).toBe("Your report is from 4 Aug 2026.");
  expect(store.create).toHaveBeenCalledTimes(1);
  expect(store.repo.insertQuestion).toHaveBeenCalledTimes(1);
});

test.each([
  { saved: "during", purged: false },
  { saved: "during", purged: true },
  { saved: "after", purged: false },
  { saved: "after", purged: true },
])("a cleared answer replays until a deletion purges it (%j)", async ({ saved, purged }) => {
  const userId = `clear-${saved}-${purged}`;
  const { ask, entered, release } = waitingQuestion(userId);
  const pending = ask("same");
  await entered;
  let releaseClear!: () => void;
  const gate = new Promise<void>((resolve) => {
    releaseClear = resolve;
  });
  const started = new Promise<void>((resolve) => {
    store.repo.clearQuestions.mockImplementationOnce(() => {
      resolve();
      return gate;
    });
  });
  const clearing = clearQuestions(userId, "profile");
  await started;
  if (saved === "after") {
    releaseClear();
    await clearing;
  }
  release();
  const item = await pending;
  if (purged) purgePendingSaves(userId);
  if (saved === "during") {
    releaseClear();
    await clearing;
  }

  const retry = await ask("same");
  expect(store.create).toHaveBeenCalledTimes(purged ? 2 : 1);
  if (purged) expect(retry.id).not.toBe(item.id);
  else expect(retry).toEqual(item);
});

test("a retry after clear chat replays the waiting answer without another call", async () => {
  vi.useFakeTimers();
  onTestFinished(() => {
    vi.useRealTimers();
  });
  const { ask, entered, release, charges } = waitingQuestion("retry");
  const pending = ask("same");
  await entered;
  await clearQuestions("retry", "profile");
  release();
  const item = await pending;
  vi.advanceTimersByTime(3_599_999);
  expect(await ask("same")).toEqual(item);
  expect(store.create).toHaveBeenCalledTimes(1);
  expect(charges).toEqual([true]);
  expect(await listQuestions("retry", "profile")).toEqual([]);

  vi.advanceTimersByTime(1);
  expect((await ask("same")).id).not.toBe(item.id);
  expect(store.create).toHaveBeenCalledTimes(2);
  expect(charges).toEqual([true, true]);
});

test.each([
  ["family", "sibling"],
  ["another", "profile"],
])("clearing %s/%s keeps the waiting question", async (owner, profile) => {
  const { ask, entered, release } = waitingQuestion("family");
  const pending = ask("waiting");
  await entered;
  await clearQuestions(owner, profile);
  release();
  const item = await pending;
  expect((await listQuestions("family", "profile")).map((row) => row.id)).toEqual([item.id]);
});

test("a retry with another account's id replays the owner's replacement", async () => {
  const { ask, rows, charges, count } = paidQuestions("foreign");
  const item = await ask("6b7c53aa-58e4-874f-8d1e-b3853f29d12a");
  expect(await ask("A")).toEqual(item);
  expect(store.create).toHaveBeenCalledTimes(1);
  expect([...rows.keys()]).toEqual([item.id]);
  expect(charges).toEqual([true]);
  expect(await count()).toBe(1);
});

test("a lost reply after a reload replays the kept answer under the new id", async () => {
  const { ask, rows, charges, count } = paidQuestions("reload");
  store.repo.insertQuestion.mockRejectedValueOnce(new Error("Save failed"));
  await expect(ask("original")).rejects.toMatchObject({ status: 500 });
  const item = await ask("reload");
  expect(await ask("reload")).toEqual(item);
  expect(store.create).toHaveBeenCalledTimes(1);
  expect([...rows.keys()]).toEqual(["original"]);
  expect(charges).toEqual([true]);
  expect(await count()).toBe(1);
});

test("the original id and both ids sharing a kept save replay the same answer", async () => {
  const { ask, rows, charges, count } = paidQuestions("tabs");
  store.repo.insertQuestion.mockRejectedValueOnce(new Error("Save failed"));
  await expect(ask("original")).rejects.toMatchObject({ status: 500 });
  const [item, other] = await Promise.all([ask("B"), ask("C")]);
  expect(other).toEqual(item);
  expect(await ask("original")).toEqual(item);
  expect(await ask("B")).toEqual(item);
  expect(await ask("C")).toEqual(item);
  expect(store.create).toHaveBeenCalledTimes(1);
  expect([...rows.keys()]).toEqual(["original"]);
  expect(charges).toEqual([true]);
  expect(await count()).toBe(1);
});

test("a kept answer saves at the paid call limit and replays after an hour", async () => {
  vi.useFakeTimers();
  onTestFinished(() => {
    vi.useRealTimers();
  });
  const { ask, rows, charges, count } = paidQuestions("kept", 28);
  const retry = () => ask("Q", "What date is on my report?");
  store.repo.insertQuestion.mockRejectedValueOnce(new Error("Save failed"));
  await expect(retry()).rejects.toMatchObject({ status: 500 });
  const replacement = "3dbcffca-3ee2-8265-863d-3c225f246f96";
  await Promise.all([ask("A"), ask(replacement)]);

  const item = await retry();
  expect(item.id).toBe("Q");
  expect(store.create).toHaveBeenCalledTimes(3);
  vi.advanceTimersByTime(3_600_001);
  expect(await retry()).toEqual(item);
  expect(store.create).toHaveBeenCalledTimes(3);
  expect([...rows.keys()]).toEqual([replacement, "Q"]);
  expect(charges).toEqual([true, true]);
  expect(await count()).toBe(30);
});

test("two paid calls store one answer and block new paid calls at the daily limit", async () => {
  const { ask, rows, charges, count } = paidQuestions("race", 28);
  const replacement = "20b11b1a-8fb4-8b65-81ec-3759b4dcc2a6";
  const [item, other] = await Promise.all([ask("A"), ask(replacement)]);
  expect(other).toEqual(item);
  for (let i = 0; i < 6; i++) {
    await expect(ask("new", "What date is on my report?")).rejects.toMatchObject({
      status: 429,
      message: dailyCapCopy,
    });
  }
  expect(store.create).toHaveBeenCalledTimes(2);
  expect([...rows.keys()]).toEqual([replacement]);
  expect(await count()).toBe(29);
  expect(charges).toEqual([true]);
  expect(store.recordUsage).toHaveBeenCalledTimes(1);
});

function episodeQuestion() {
  const data = storedSnapshot();
  const report = data.reports[0]!;
  const reports = new Map([[report.id, report]]);
  const episode = {
    id: ids.episode,
    startedOn: "2026-06-01",
    endedOn: null,
    hasSummary: true,
    summary: ["HbA1c was 9.1"],
  };
  const deleted = { ...report, id: "deleted", date: "2026-06-02", episodeId: episode.id };
  store.repo.findSnapshot.mockImplementationOnce(async () => ({
    ...data,
    reports: [...reports.values()],
    findings: [],
    episodes: [episode],
    markers: [...reports.keys()].map((reportId) => ({
      reportId,
      markerKey: "hba1c",
      rawName: "HbA1c",
      unit: "%",
      value: reportId === deleted.id ? 9.1 : 5.9,
      valueText: null,
      labRangeLow: 4,
      labRangeHigh: 5.6,
      calibratedLow: 4,
      calibratedHigh: 5.6,
      status: "watch" as const,
    })),
  }));
  store.findOwnedEpisode.mockResolvedValue({
    id: episode.id,
    summary: { hash: "old", sentences: episode.summary },
  });
  store.listEpisodeReports.mockImplementation(async () =>
    [...reports.values()].filter((row) => row.episodeId === episode.id),
  );
  store.repo.insertQuestion.mockResolvedValueOnce(question("q1", "owner", []));
  store.create.mockRejectedValue(new Error("offline"));
  return { reports, deleted, episode, edge: store, question: "What was my HbA1c?" };
}

test("the model context excludes an episode summary from a deleted report", async () => {
  const { reports, deleted, episode, edge, question } = episodeQuestion();
  reports.set(deleted.id, deleted);
  expect(reports.get(deleted.id)?.episodeId).toBe(episode.id);
  expect(reports.delete(deleted.id)).toBe(true);
  await askQuestion("owner", "profile", { question });
  const context: string = edge.create.mock.calls[0]![0].messages[0]!.content[0]!.text;
  expect(context).toContain("5.9");
  expect(context).toContain("Reports, oldest first (1 in total)");
  expect(context).toContain("Reports: none.");
  expect(context.split("\n").filter((line) => line.includes("9.1"))).toEqual([]);
});

test("a stale summary stays out of the model context even when the episode has reports", async () => {
  const { reports, episode, question } = episodeQuestion();
  reports.get(ids.report)!.episodeId = episode.id;
  await askQuestion("owner", "profile", { question });
  expect(store.create.mock.calls[0]![0].messages[0]!.content[0]!.text).not.toContain("9.1");
  expect(store.create).toHaveBeenCalledOnce();
  expect(store.saveSummary).not.toHaveBeenCalled();
});

test("an episode citation cannot support a number from a stale summary", async () => {
  const { reports, episode, question } = episodeQuestion();
  reports.get(ids.report)!.episodeId = episode.id;
  const input = { kind: "answer", sentences: [{ text: "The value was 9.1.", cites: ["E1"] }] };
  store.create.mockResolvedValue({
    content: [{ type: "tool_use", name: "answer_question", input }],
    stop_reason: "tool_use",
    usage: { input_tokens: 100, output_tokens: 20 },
  });

  await askQuestion("owner", "profile", { question });
  expect(store.repo.insertQuestion.mock.calls[0]![0]).toMatchObject({
    refusalKind: "fallback",
    rules: expect.arrayContaining(["number_not_in_fact"]),
  });
});

test("the model context includes a current episode summary without regenerating it", async () => {
  const { reports, episode, question } = episodeQuestion();
  reports.get(ids.report)!.episodeId = episode.id;
  const { episodesRoutes } = await import("../episodes/index.js");
  const app = new Hono<AuthEnv>()
    .use(async (c, next) => {
      c.set("userId", "owner");
      await next();
    })
    .route("/episodes", episodesRoutes)
    .onError(handleError);
  const text = "This episode covers one visit.";
  const input = { sentences: [{ text, citedKeys: [] }] };
  store.create.mockResolvedValueOnce({
    content: [{ type: "tool_use", name: "write_summary", input }],
    stop_reason: "tool_use",
    usage: { input_tokens: 100, output_tokens: 20 },
  });
  expect((await app.request(`/episodes/${episode.id}`)).status).toBe(200);
  const summary = store.saveSummary.mock.calls[0]![1];
  store.findOwnedEpisode.mockResolvedValue({ id: episode.id, summary });
  vi.clearAllMocks();

  await askQuestion("owner", "profile", { question });
  expect(store.create.mock.calls[0]![0].messages[0]!.content[0]!.text).toContain(text);
  expect(store.create).toHaveBeenCalledOnce();
  expect(store.saveSummary).not.toHaveBeenCalled();
});
