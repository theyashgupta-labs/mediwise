import Anthropic from "@anthropic-ai/sdk";
import repeat from "@mediwise/engine/fixtures/repeat-study.json" with { type: "json" };
import type { AssistantCite } from "@mediwise/shared";
import { beforeEach, expect, onTestFinished, test, vi } from "vitest";

import { AppError } from "../../common/errors.js";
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
  episode: "ep000000-0000-4000-8000-000000000001",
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
    isOverBudget: vi.fn(),
    recordUsage: vi.fn(),
    assertQuestionLeft: vi.fn(),
    repo: {
      clearQuestions: vi.fn(),
      countQuestionsToday: vi.fn(),
      findQuestion: vi.fn(),
      findQuestionId: vi.fn(),
      findSnapshot: vi.fn<() => Promise<StoredSnapshot>>(),
      listQuestions: vi.fn(),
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
vi.mock("../findings/findings.repo.js", () => ({ findVisits: store.findVisits }));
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
  questionsLeftOf: () => 1,
}));

vi.mock("../profiles/profiles.repo.js", () => ({
  findProfileById: async () => ({ id: "profile" }),
}));

const { askQuestion, clearQuestions, countReviews, loadReviewDay, storeReview, withAge } =
  await import("./assistant.service.js");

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
  repo.insertQuestion.mockImplementation(async (row: Row, charge?: () => boolean) => {
    if (row.id === "A" || rows.has(row.id)) return { conflict: rows.get(row.id) };
    charges.push(charge?.() ?? false);
    const { id, question, answer, refusalKind, focusReportId } = row;
    const item = { id, question, answer, refusalKind, focusReportId, flaggedAt: null };
    rows.set(id, { ...item, profileId: row.profileId });
    return item;
  });
  repo.insertClearedQuestion.mockImplementation(async (row: Row) => {
    if (!rows.has(row.id)) charges.push(false);
  });
  repo.countQuestionsToday.mockImplementation(async () => earlier + charges.length);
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

test("a kept answer saves when stored questions fill the day", async () => {
  const { ask, charges } = paidQuestions("full-day", questionsPerDay - 1);
  store.repo.insertQuestion.mockRejectedValueOnce(new Error("Save failed"));
  await expect(ask("original")).rejects.toMatchObject({ status: 500 });
  await ask("urgent", "I have chest pain");

  store.repo.findSnapshot.mockResolvedValue({ ...storedSnapshot(), reports: [] });
  await expect(ask("empty")).rejects.toMatchObject({ status: 429, message: dailyCapCopy });
  store.repo.findSnapshot.mockResolvedValue(storedSnapshot());
  expect((await ask("retry")).id).toBe("original");
  expect(charges).toEqual([false, true]);
  expect(store.create).toHaveBeenCalledOnce();
});

function loseCommitReply() {
  const insert = store.repo.insertQuestion.getMockImplementation()!;
  store.repo.insertQuestion.mockImplementationOnce(async (...args) => {
    await insert(...args);
    throw new Error("Connection closed");
  });
}

test("a reload after a new report gets a new answer despite a lost commit reply", async () => {
  const { ask, rows, charges } = paidQuestions("new-report", questionsPerDay - 2);
  loseCommitReply();
  await expect(ask("original")).rejects.toMatchObject({ status: 500 });
  store.repo.listQuestions.mockResolvedValue([...rows.values()]);
  const snapshot = storedSnapshot();
  snapshot.reports.push({ ...snapshot.reports[0]!, id: ids.otherReport, date: "2026-08-05" });
  store.repo.findSnapshot.mockResolvedValue(snapshot);

  expect((await ask("reload")).id).toBe("reload");
  expect(store.create).toHaveBeenCalledTimes(2);
  expect(charges).toEqual([true, true]);
});

test("a reload replays the newer saved answer after history changes", async () => {
  const { ask, rows, charges } = paidQuestions("new-history");
  store.repo.insertQuestion.mockRejectedValueOnce(new Error("Save failed"));
  await expect(ask("first")).rejects.toMatchObject({ status: 500 });
  const earlier = question("other", "new-history", []);
  store.repo.listQuestions.mockResolvedValue([earlier]);
  loseCommitReply();
  await expect(ask("second")).rejects.toMatchObject({ status: 500 });
  store.repo.listQuestions.mockResolvedValue([...rows.values(), earlier]);

  expect((await ask("reload")).id).toBe("second");
  expect(store.create).toHaveBeenCalledTimes(2);
  expect(charges).toEqual([true]);
});

test("a timeout with unknown billing uses a daily slot when the save fails", async () => {
  const { ask } = paidQuestions("timeout", questionsPerDay - 1);
  store.create.mockRejectedValueOnce(new Anthropic.APIConnectionTimeoutError());
  store.repo.insertQuestion.mockRejectedValueOnce(new Error("Save failed"));
  await expect(ask("original")).rejects.toMatchObject({ status: 500 });
  await expect(ask("next", "What date is on my report?")).rejects.toMatchObject({
    status: 429,
    message: dailyCapCopy,
  });
  expect(store.create).toHaveBeenCalledOnce();
});

test("a cleared row replaces the daily slot when a kept save loses its profile", async () => {
  const { ask, charges } = paidQuestions("lost-profile", questionsPerDay - 2);
  store.repo.insertQuestion.mockRejectedValueOnce(new Error("Save failed"));
  await expect(ask("original")).rejects.toMatchObject({ status: 500 });
  const missing = new Error("Missing", { cause: { code: "23503" } });
  store.repo.insertQuestion.mockRejectedValueOnce(missing);
  await expect(ask("retry")).rejects.toMatchObject({ status: 404 });
  await ask("next", "What date is on my report?");
  expect(charges).toEqual([false, true]);
});

test("a full day permits replay of a committed answer with matching report data", async () => {
  const { ask, rows, charges } = paidQuestions("full-reload", questionsPerDay - 1);
  loseCommitReply();
  await expect(ask("original")).rejects.toMatchObject({ status: 500 });
  store.repo.listQuestions.mockResolvedValue([...rows.values()]);
  store.isOverBudget.mockResolvedValue(true);
  store.assertQuestionLeft.mockRejectedValue(
    new AppError(402, "You have no questions left. Buy credits to ask more questions."),
  );

  expect((await ask("reload")).id).toBe("original");
  await expect(ask("again")).rejects.toMatchObject({ status: 429, message: dailyCapCopy });
  expect(charges).toEqual([true]);
  expect(store.create).toHaveBeenCalledOnce();
});

test("a reload after a lost commit reply replays the row even with new history", async () => {
  const { ask, rows, charges } = paidQuestions("commit", questionsPerDay - 2);
  loseCommitReply();
  await expect(ask("original")).rejects.toMatchObject({ status: 500 });
  store.repo.listQuestions.mockResolvedValue([...rows.values()]);

  store.assertQuestionLeft.mockRejectedValueOnce(
    new AppError(402, "You have no questions left. Buy credits to ask more questions."),
  );
  const item = await ask("reload");
  expect(item.id).toBe("original");
  expect(await ask("reload")).toEqual(item);
  expect((await ask("again")).id).toBe("again");
  expect(charges).toEqual([true, true]);
  expect(store.create).toHaveBeenCalledTimes(2);
});

test("a paid answer that fails to save uses the last daily slot", async () => {
  const { ask, charges } = paidQuestions("last-slot", questionsPerDay - 1);
  store.repo.insertQuestion.mockRejectedValueOnce(new Error("Save failed"));
  await expect(ask("original")).rejects.toMatchObject({ status: 500 });
  await expect(ask("next", "What date is on my report?")).rejects.toMatchObject({
    status: 429,
    message: dailyCapCopy,
  });
  expect(charges).toEqual([]);
  expect(store.create).toHaveBeenCalledOnce();
});

test("saving a kept answer uses only one daily slot", async () => {
  const { ask, charges } = paidQuestions("one-slot", questionsPerDay - 2);
  store.repo.insertQuestion.mockRejectedValueOnce(new Error("Save failed"));
  await expect(ask("original")).rejects.toMatchObject({ status: 500 });
  await ask("retry");
  await ask("next", "What date is on my report?");
  expect(charges).toEqual([true, true]);
  expect(store.create).toHaveBeenCalledTimes(2);
});

test("a failed save without tokens leaves the last daily slot available", async () => {
  const { ask, charges } = paidQuestions("offline", questionsPerDay - 1);
  const cause = new Error("Offline", { cause: { syscall: "connect" } });
  store.create.mockRejectedValueOnce(new Anthropic.APIConnectionError({ cause }));
  store.repo.insertQuestion.mockRejectedValueOnce(new Error("Save failed"));
  await expect(ask("original")).rejects.toMatchObject({ status: 500 });
  await ask("next", "What date is on my report?");
  expect(charges).toEqual([true]);
});

test("a second tab that starts during a kept save replays it after delivery", async () => {
  const { ask, rows, charges } = paidQuestions("slow-tab");
  store.repo.insertQuestion.mockRejectedValueOnce(new Error("Save failed"));
  await expect(ask("original")).rejects.toMatchObject({ status: 500 });

  const insert = store.repo.insertQuestion.getMockImplementation()!;
  let second: ReturnType<typeof ask> | undefined;
  store.repo.insertQuestion.mockImplementationOnce(async (...args) => {
    const row = await insert(...args);
    store.repo.listQuestions.mockResolvedValue([...rows.values()]);
    store.repo.findQuestionId.mockImplementationOnce(async () => {
      await first;
      return undefined;
    });
    second = ask("second");
    return row;
  });
  const first = ask("first");
  const item = await first;
  expect(await second).toEqual(item);
  expect(charges).toEqual([true]);
  expect(store.create).toHaveBeenCalledOnce();
});

test("a history read that spans a failed save and its retry replays the answer", async () => {
  const { ask, rows, charges } = paidQuestions("slow-history");
  store.repo.listQuestions.mockImplementationOnce(async () => {
    store.repo.insertQuestion.mockRejectedValueOnce(new Error("Save failed"));
    await expect(ask("original")).rejects.toMatchObject({ status: 500 });
    await ask("retry");
    return [...rows.values()];
  });

  expect((await ask("waiting")).id).toBe("original");
  expect(charges).toEqual([true]);
  expect(store.create).toHaveBeenCalledOnce();
});

test.each([
  ["answer", "answer", "older", "newer"],
  ["answer", "answer", "newer", "newer"],
  ["answer", "timeout", "older", "older"],
  ["answer", "timeout", "newer", "older"],
  ["timeout", "answer", "older", "newer"],
  ["timeout", "answer", "newer", "newer"],
  ["timeout", "timeout", "older", "newer"],
  ["timeout", "timeout", "newer", "newer"],
  ["timeout", "offline", "older", "older"],
  ["offline", "timeout", "newer", "newer"],
  ["answer", "answer", "newer after clear", "newer"],
  ["answer", "timeout", "newer after clear", "newer"],
])(
  "an older %s and newer %s with %s failing first replay the %s result",
  async (older, newer, first, winner) => {
    const userId = [older, newer, first].join("-");
    const { ask, charges } = paidQuestions(userId, questionsPerDay - 2);
    const answer = store.create.getMockImplementation()!;
    const outcomes = { older, newer };
    const cleared = first === "newer after clear";
    const hasAnswer = (!cleared && older === "answer") || newer === "answer";
    const firstId = first === "older" ? "older" : "newer";
    let resume!: () => void;
    const bothStarted = new Promise<void>((resolve) => {
      resume = resolve;
    });
    for (const [id, outcome] of Object.entries(outcomes)) {
      store.create.mockImplementationOnce(async (request) => {
        if (id === "newer") resume();
        await bothStarted;
        if (id !== firstId) await firstFailure;
        if (outcome === "answer") return answer(request);
        if (outcome === "timeout") throw new Anthropic.APIConnectionTimeoutError();
        const cause = new Error("Offline", { cause: { syscall: "connect" } });
        throw new Anthropic.APIConnectionError({ cause });
      });
    }
    const committed = hasAnswer ? 0 : cleared ? 1 : 2;
    for (let i = 0; i < 2; i++) {
      if (i < committed) loseCommitReply();
      else store.repo.insertQuestion.mockRejectedValueOnce(new Error("Save failed"));
    }
    const earlier = expect(ask("older")).rejects.toMatchObject({ status: 500 });
    if (cleared) await clearQuestions(userId, "profile");
    const later = expect(ask("newer")).rejects.toMatchObject({ status: 500 });
    const firstFailure = firstId === "older" ? earlier : later;
    await Promise.all([earlier, later]);

    expect((await ask("retry")).id).toBe(winner);
    await expect(ask("next", "What date is on my report?")).rejects.toMatchObject({
      status: 429,
      message: dailyCapCopy,
    });
    expect(store.create).toHaveBeenCalledTimes(2);
    expect(charges).toEqual(hasAnswer ? [true] : Array<boolean>(committed).fill(false));
  },
);
