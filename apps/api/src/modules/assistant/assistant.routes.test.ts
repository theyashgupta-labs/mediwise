import Anthropic from "@anthropic-ai/sdk";
import { Hono } from "hono";
import { beforeEach, describe, expect, onTestFinished, test, vi } from "vitest";
import { AppError } from "../../common/errors.js";
import { handleError } from "../../common/problem.js";
import { env } from "../../config/env.js";
import type { AuthEnv } from "../../middleware/auth.js";
import { addUnrecordedCall, stepUsage } from "../extraction/index.js";
import { pendingSave, purgePendingSaves } from "../spend/index.js";
import type { Snapshot } from "./assistant.context.js";
import { refusalCopy, unavailableCopy } from "./assistant.copy.js";

const ids = vi.hoisted(() => ({
  profile: "5f0c6a8e-6c1a-4a39-9c43-2c1f7c3e2a10",
  bobProfile: "7b2e8c0a-8e3c-4c5b-9e65-4e3b9e5a4c32",
  report: "e1000000-0000-4000-8000-000000000001",
  otherReport: "e1000000-0000-4000-8000-000000000009",
}));

const store = vi.hoisted(() => {
  type Row = {
    id: string;
    userId: string;
    profileId: string;
    focusReportId: string | null;
    question: string;
    answer: { sentences: { text: string; cites: unknown[] }[] };
    refusalKind: string | null;
    rules?: string[];
    model?: string | null;
    costCents?: number;
    charged?: boolean;
    flaggedAt: Date | null;
    createdAt: Date;
  };
  const rows: Row[] = [];
  const owners: Record<string, string> = {};
  const state = {
    enabled: true,
    overCap: false,
    snapshot: undefined as unknown,
    questionsLeft: 5,
    freeCredits: 0,
    today: 0,
    payments: false,
  };
  const create = vi.fn();
  const pick = ({
    id,
    question,
    focusReportId,
    answer,
    refusalKind,
    flaggedAt,
    createdAt,
  }: Row) => ({
    id,
    question,
    focusReportId,
    answer,
    refusalKind,
    flaggedAt,
    createdAt,
  });
  return {
    rows,
    owners,
    state,
    create,
    repo: {
      findSnapshot: async () => state.snapshot,
      isProfileReport: async (profileId: string, reportId: string) =>
        profileId === "5f0c6a8e-6c1a-4a39-9c43-2c1f7c3e2a10" &&
        reportId === "e1000000-0000-4000-8000-000000000001",
      findQuestionId: async (id: string) =>
        rows.some((row) => row.id === id) ? { id } : undefined,
      findQuestion: async (userId: string, id: string) => {
        const row = rows.find((item) => item.userId === userId && item.id === id);
        return row && { ...pick(row), profileId: row.profileId };
      },
      insertQuestion: async (
        row: Omit<Row, "flaggedAt" | "createdAt" | "refusalKind"> & {
          refusalKind?: string | null;
        },
        canCharge?: (counts: { reads: number; packs: number; charged: number }) => boolean,
      ) => {
        const stored = {
          ...row,
          charged: canCharge?.({ reads: 1, packs: 0, charged: 5 - state.questionsLeft }) ?? false,
          refusalKind: row.refusalKind ?? null,
          flaggedAt: null,
          createdAt: new Date(Date.UTC(2026, 9, 13, 0, rows.length)),
        };
        rows.push(stored);
        return { id: stored.id, createdAt: stored.createdAt, flaggedAt: stored.flaggedAt };
      },
      listQuestions: async (userId: string, profileId: string, limit: number) =>
        rows
          .filter((row) => row.userId === userId && row.profileId === profileId)
          .toSorted((a, b) => b.createdAt.getTime() - a.createdAt.getTime())
          .slice(0, limit)
          .map(pick),
      findCiteRows: async () => ({
        reports: [
          {
            id: "e1000000-0000-4000-8000-000000000001",
            title: "Blood panel",
            labName: "Sunrise Diagnostics",
            date: "2026-08-04",
          },
        ],
        studies: [],
        findings: [],
        followUps: [],
        episodes: [],
      }),
      countQuestionsToday: async () => state.today,
      insertClearedQuestion: async () => undefined,
      clearQuestions: async (userId: string, profileId: string) => {
        const keep = rows.filter((row) => row.userId !== userId || row.profileId !== profileId);
        rows.splice(0, rows.length, ...keep);
      },
      flagQuestion: async (userId: string, id: string) => {
        const row = rows.find((item) => item.id === id && item.userId === userId);
        if (!row) return undefined;
        row.flaggedAt ??= new Date();
        return pick(row);
      },
    },
    creditsRepo: {
      findQuestionCounts: async () => ({ reads: 1, packs: 0, charged: 5 - state.questionsLeft }),
      findCreditUsage: async () => ({ balance: state.freeCredits, readsToday: 0, waiting: 0 }),
    },
    profilesRepo: {
      findProfileById: async (owner: string, id: string) =>
        owners[id] === owner ? { id, isSelf: true } : undefined,
    },
    spendRepo: {
      listUserJobsLast30Days: async () => [],
      listUserQuestionsLast30Days: async () => [],
      insertLostUsage: vi.fn(),
      listQuestionsThisMonth: async () => [],
      listJobsThisMonth: async () =>
        state.overCap
          ? [{ userId: "alice", status: "done", usage: null, inputTokens: 2e9, outputTokens: 0 }]
          : [],
    },
  };
});

vi.mock("./assistant.repo.js", () => store.repo);
vi.mock("../profiles/profiles.repo.js", () => store.profilesRepo);
vi.mock("../credits/credits.repo.js", () => store.creditsRepo);
vi.mock("../spend/spend.repo.js", () => ({
  ...store.spendRepo,
  insertLostUsage: (owner: string | null, tokens: { estimate?: true }, source?: string) => {
    if (!tokens.estimate) return store.spendRepo.insertLostUsage(owner, tokens, source);
  },
  deleteUsageEstimate: vi.fn(),
}));
vi.mock("../../lib/anthropic.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../lib/anthropic.js")>()),
  anthropic: { messages: { create: store.create } },
}));
vi.mock("../../config/env.js", async (importOriginal) => {
  const { env } = await importOriginal<typeof import("../../config/env.js")>();
  return {
    env: new Proxy(env, {
      get: (target, key) =>
        key === "ASSISTANT_ENABLED"
          ? store.state.enabled
          : key === "PAYMENTS_ENABLED"
            ? store.state.payments
            : (target as Record<string | symbol, unknown>)[key],
    }),
  };
});

const { profileQuestionsRoutes, questionsRoutes } = await import("./assistant.routes.js");

const app = new Hono<AuthEnv>()
  .use(async (c, next) => {
    c.set("userId", c.req.header("x-user") ?? "alice");
    await next();
  })
  .route("/profiles", profileQuestionsRoutes)
  .route("/questions", questionsRoutes);
app.onError(handleError);

const snapshot: Snapshot = {
  person: { ageYears: 40, sex: "male", ancestry: "south_asian" },
  reports: [
    {
      id: ids.report,
      date: "2026-08-04",
      createdAt: new Date("2026-08-05T00:00:00Z"),
      labName: "Sunrise Diagnostics",
      score: 81,
      tier: "gold",
      coverage: 100,
      verdict: "One marker needs attention.",
      patterns: [],
      episodeId: null,
    },
  ],
  markers: [
    {
      reportId: ids.report,
      markerKey: "hba1c",
      rawName: "HbA1c",
      value: 5.9,
      valueText: null,
      unit: "%",
      labRangeLow: 4,
      labRangeHigh: 5.6,
      status: "watch",
      calibratedLow: 4,
      calibratedHigh: 5.6,
    },
  ],
  studies: [],
  findings: [],
  followUps: [],
  links: [],
  episodes: [],
};

function toolUse(input: unknown): Anthropic.Message {
  return {
    id: "msg",
    type: "message",
    role: "assistant",
    model: "claude-haiku-5-5",
    content: [{ type: "tool_use", id: "toolu", name: "answer_question", input }],
    stop_reason: "tool_use",
    stop_sequence: null,
    usage: {
      input_tokens: 500,
      output_tokens: 100,
      cache_creation_input_tokens: 2_000,
      cache_read_input_tokens: 0,
    },
  } as Anthropic.Message;
}

const good = {
  kind: "answer",
  sentences: [{ text: "Your HbA1c was 5.9 % on 4 Aug 2026.", cites: ["R1:hba1c"] }],
};
const invented = {
  kind: "answer",
  sentences: [{ text: "Your HbA1c was 6.4 % on 4 Aug 2026.", cites: ["R1:hba1c"] }],
};

function ask(body: unknown, profile = ids.profile, user = "alice") {
  return app.request(`/profiles/${profile}/questions`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-user": user },
    body: JSON.stringify(body),
  });
}

let minute = 0;

beforeEach(() => {
  minute += 1;
  vi.spyOn(Date, "now").mockReturnValue(Date.UTC(2026, 9, 14) + minute * 61_000);
  store.rows.splice(0);
  store.create.mockReset();
  store.spendRepo.insertLostUsage.mockClear();
  store.state.enabled = true;
  store.state.overCap = false;
  store.state.questionsLeft = 5;
  store.state.freeCredits = 0;
  store.state.today = 0;
  store.state.payments = false;
  store.state.snapshot = structuredClone(snapshot);
  store.owners[ids.profile] = "alice";
  store.owners[ids.bobProfile] = "bob";
});

describe("assistant routes", () => {
  test("with ASSISTANT_ENABLED off every assistant route answers 404", async () => {
    store.state.enabled = false;
    const responses = await Promise.all([
      ask({ question: "What was my HbA1c?" }),
      app.request(`/profiles/${ids.profile}/questions`),
      app.request(`/profiles/${ids.profile}/questions`, { method: "DELETE" }),
      app.request(`/questions/${ids.report}/flag`, { method: "POST" }),
    ]);
    expect(responses.map(({ status }) => status)).toEqual([404, 404, 404, 404]);
    expect(store.create).not.toHaveBeenCalled();
  });

  test("a question over 500 characters or an empty one answers 400", async () => {
    expect((await ask({ question: "a".repeat(501) })).status).toBe(400);
    expect((await ask({ question: "   " })).status).toBe(400);
    expect(store.rows).toHaveLength(0);
  });

  test("a malformed question id answers 400 before any Claude call", async () => {
    const response = await ask({ question: "What was my HbA1c?", questionId: "bad-id" });
    expect(response.status).toBe(400);
    expect(store.create).not.toHaveBeenCalled();
  });

  test("parallel posts with mixed-case profile and question ids share one Claude call", async () => {
    const questionId = "abcdef01-0000-4000-8000-000000000001";
    const question = "What was my HbA1c?";
    store.owners[ids.profile.toUpperCase()] = "alice";
    store.create.mockResolvedValue(toolUse(good));
    const responses = await Promise.all([
      ask({ question, questionId: questionId.toUpperCase() }),
      ask({ question, questionId }, ids.profile.toUpperCase()),
    ]);
    for (const response of responses) {
      expect(response.status).toBe(201);
      expect(await response.json()).toMatchObject({ id: questionId });
    }
    expect(store.create).toHaveBeenCalledTimes(1);
  });

  test("an emergency question returns the fixed copy and makes no Claude call", async () => {
    const response = await ask({ question: "I have chest pain. Is my ECG okay?" });
    expect(response.status).toBe(201);
    expect(await response.json()).toMatchObject({
      refusalKind: "emergency",
      copy: refusalCopy.emergency,
      sentences: [],
    });
    expect(store.create).not.toHaveBeenCalled();
    expect(store.rows[0]).toMatchObject({ refusalKind: "emergency" });
  });

  test("a dose question returns the treatment copy and makes no Claude call", async () => {
    const response = await ask({ question: "What dose of vitamin D should I take?" });
    expect(await response.json()).toMatchObject({ copy: refusalCopy.treatment });
    expect(store.create).not.toHaveBeenCalled();
  });

  test("the hard stop blocks questions that need Claude but keeps the emergency copy available", async () => {
    const previous = env.CLAUDE_HARD_STOP;
    onTestFinished(() => {
      env.CLAUDE_HARD_STOP = previous;
    });
    env.CLAUDE_HARD_STOP = true;
    store.create.mockResolvedValue(toolUse(good));

    const response = await ask({ question: "What was my HbA1c?" });
    expect(response.status).toBe(503);
    expect(await response.json()).toMatchObject({ title: unavailableCopy });
    expect(store.rows).toHaveLength(0);

    const emergency = await ask({ question: "I have chest pain" });
    expect(emergency.status).toBe(201);
    expect(await emergency.json()).toMatchObject({
      refusalKind: "emergency",
      copy: refusalCopy.emergency,
    });
    expect(store.create).not.toHaveBeenCalled();
  });

  test("the hard stop gives emergency numbers when the word check misses a symptom", async () => {
    const previous = env.CLAUDE_HARD_STOP;
    onTestFinished(() => {
      env.CLAUDE_HARD_STOP = previous;
    });
    env.CLAUDE_HARD_STOP = true;

    const response = await ask({ question: "My chest hurts" });

    expect(response.status).toBe(503);
    const { title } = (await response.json()) as { title: string };
    expect(title).toContain("112");
    expect(title).toContain("14416");
    expect(store.create).not.toHaveBeenCalled();
  });

  test("over the monthly cap the question answers 503 with the fixed copy and stores nothing", async () => {
    store.state.overCap = true;
    const response = await ask({ question: "What was my HbA1c?" });
    expect(response.status).toBe(503);
    expect(await response.json()).toMatchObject({ title: unavailableCopy });
    expect(store.create).not.toHaveBeenCalled();
    expect(store.rows).toHaveLength(0);
  });

  test("with no question left the question answers 402 with the copy for the next step and stores nothing", async () => {
    store.state.questionsLeft = 0;
    store.state.freeCredits = 1;
    const response = await ask({ question: "What was my HbA1c?" });
    expect(response.status).toBe(402);
    expect(await response.json()).toMatchObject({
      title: "You have no questions left. Use 1 credit to get 20 more questions.",
    });
    store.state.freeCredits = 0;
    expect(await (await ask({ question: "What was my HbA1c?" })).json()).toMatchObject({
      title: "You have no questions left. Add a report to get 5 more questions.",
    });
    store.state.payments = true;
    expect(await (await ask({ question: "What was my HbA1c?" })).json()).toMatchObject({
      title: "You have no questions left. Buy credits to ask more questions.",
    });
    expect(store.create).not.toHaveBeenCalled();
    expect(store.rows).toHaveLength(0);
  });

  test("at the daily cap the question answers 429 with the daily copy and stores nothing", async () => {
    store.state.today = 30;
    const response = await ask({ question: "What was my HbA1c?" });
    expect(response.status).toBe(429);
    expect(await response.json()).toMatchObject({
      title: "You can ask 30 questions in one day. Try again tomorrow.",
    });
    expect(store.create).not.toHaveBeenCalled();
    expect(store.rows).toHaveLength(0);
  });

  test("an owner gets cited sentences, stored with report ids, model, usage, cost and charged true", async () => {
    store.create.mockResolvedValueOnce(toolUse(good));
    const response = await ask({ question: "What was my HbA1c?", reportId: ids.report });
    expect(response.status).toBe(201);
    expect(await response.json()).toMatchObject({
      refusalKind: null,
      copy: null,
      focusReportId: ids.report,
      sentences: [
        {
          text: "Your HbA1c was 5.9 % on 4 Aug 2026.",
          cites: [{ kind: "value", reportId: ids.report, target: "hba1c" }],
        },
      ],
    });
    const [row] = store.rows;
    expect(row).toMatchObject({ model: "claude-haiku-5-5", rules: [] });
    expect(row).toHaveProperty("charged", true);
    expect(row?.costCents).toBeGreaterThan(0);
  });

  test("the request caches the system prompt and the profile block and names the open report", async () => {
    store.create.mockResolvedValueOnce(toolUse(good));
    await ask({ question: "What was my HbA1c?", reportId: ids.report });
    const body = store.create.mock.calls[0]![0] as Anthropic.MessageCreateParamsNonStreaming;
    expect(body.thinking).toEqual({ type: "disabled" });
    expect(body.system).toEqual([
      expect.objectContaining({ cache_control: { type: "ephemeral" } }),
    ]);
    const [profile, tail] = body.messages[0]!.content as Anthropic.TextBlockParam[];
    expect(profile).toMatchObject({ cache_control: { type: "ephemeral" } });
    expect(profile!.text).toContain("R1:hba1c 5.9 %");
    expect(tail!.text).toContain("The person has R1 open.");
    expect(tail!.text).toContain("New question: What was my HbA1c?");
  });

  test("the last 3 questions of the chat go into the next request, oldest first", async () => {
    for (const question of ["One?", "Two?", "Three?", "Four?", "Five?"]) {
      store.create.mockResolvedValueOnce(toolUse(good));
      await ask({ question });
    }
    const body = store.create.mock.calls[4]![0] as Anthropic.MessageCreateParamsNonStreaming;
    const tail = (body.messages[0]!.content as Anthropic.TextBlockParam[])[1]!.text;
    expect(tail).not.toContain("Question: One?");
    expect(tail.indexOf("Question: Two?")).toBeGreaterThan(-1);
    expect(tail.indexOf("Question: Two?")).toBeLessThan(tail.indexOf("Question: Four?"));
    expect(tail).toContain("Answer: Your HbA1c was 5.9 % on 4 Aug 2026.");
  });

  test.each(["first", "corrected"])(
    "a 503 on the %s draft costs one question when the retry answers",
    async (draft) => {
      const corrected = draft === "corrected";
      if (corrected) store.create.mockResolvedValueOnce(toolUse(invented));
      store.create
        .mockRejectedValueOnce(new Anthropic.APIError(503, {}, "Unavailable", new Headers()))
        .mockResolvedValueOnce(toolUse(good));

      const response = await ask({ question: "What was my HbA1c?" });

      expect(response.status).toBe(201);
      expect(await response.json()).toMatchObject({
        refusalKind: null,
        copy: null,
        sentences: [{ text: good.sentences[0]!.text }],
      });
      const failedIndex = corrected ? 1 : 0;
      expect(store.create).toHaveBeenCalledTimes(failedIndex + 2);
      const request = store.create.mock.calls[failedIndex]![0];
      expect(store.create.mock.calls[failedIndex + 1]![0]).toEqual(request);
      const usage = stepUsage(env.ANTHROPIC_ASSISTANT_MODEL);
      addUnrecordedCall(usage, request);
      const returnedDrafts = corrected ? 2 : 1;
      expect(store.rows).toMatchObject([
        {
          charged: true,
          refusalKind: null,
          answer: { sentences: [{ text: good.sentences[0]!.text }] },
          usage: {
            ...usage,
            inputTokens: 500 * returnedDrafts,
            cacheWriteTokens: 2_000 * returnedDrafts,
            outputTokens: 100 * returnedDrafts,
          },
        },
      ]);
    },
  );

  test("two 503s store one uncharged fallback and count both attempts", async () => {
    store.create.mockRejectedValue(new Anthropic.APIError(503, {}, "Unavailable", new Headers()));

    const response = await ask({ question: "What was my HbA1c?" });

    expect(response.status).toBe(201);
    expect(await response.json()).toMatchObject({
      refusalKind: "fallback",
      copy: refusalCopy.fallback,
      sentences: [],
    });
    expect(store.create).toHaveBeenCalledTimes(2);
    const usage = stepUsage(env.ANTHROPIC_ASSISTANT_MODEL);
    for (const [request] of store.create.mock.calls) addUnrecordedCall(usage, request);
    expect(store.rows).toMatchObject([
      { charged: false, refusalKind: "fallback", answer: { sentences: [] }, usage },
    ]);
  });

  test("a rejected first answer gets one retry with the problems, and the retry is stored", async () => {
    store.create.mockResolvedValueOnce(toolUse(invented)).mockResolvedValueOnce(toolUse(good));
    const response = await ask({ question: "What was my HbA1c?" });
    expect(await response.json()).toMatchObject({
      sentences: [{ text: "Your HbA1c was 5.9 % on 4 Aug 2026." }],
    });
    expect(store.create).toHaveBeenCalledTimes(2);
    const retry = store.create.mock.calls[1]![0] as Anthropic.MessageCreateParamsNonStreaming;
    expect(JSON.stringify(retry.messages)).toContain("6.4, which is not in the cited facts");
    expect(store.rows[0]?.rules).toEqual(["number_not_in_fact"]);
  });

  test("two failed answers store the fallback copy", async () => {
    store.create.mockResolvedValue(toolUse(invented));
    const response = await ask({ question: "What was my HbA1c?" });
    expect(await response.json()).toMatchObject({
      refusalKind: "fallback",
      copy: refusalCopy.fallback,
      sentences: [],
    });
    expect(store.create).toHaveBeenCalledTimes(2);
  });

  test("a worry refusal returns the cited facts and then the worry copy", async () => {
    store.create.mockResolvedValueOnce(toolUse({ ...good, kind: "refuse", refuseKind: "worry" }));
    const response = await ask({ question: "Should I worry about my HbA1c?" });
    expect(await response.json()).toMatchObject({
      refusalKind: "worry",
      copy: refusalCopy.worry,
      sentences: [{ text: "Your HbA1c was 5.9 % on 4 Aug 2026." }],
    });
  });

  test("the log line holds ids, outcome, rules, tokens and cost, and no question, answer or marker", async () => {
    const lines: string[] = [];
    const spy = vi.spyOn(console, "log").mockImplementation((...args) => {
      lines.push(args.join(" "));
    });
    store.create.mockResolvedValueOnce(toolUse(invented)).mockResolvedValueOnce(toolUse(good));
    await ask({ question: "What was my secret HbA1c question?" });
    spy.mockRestore();
    const line = lines.find((text) => text.includes("assistant question="));
    expect(line).toMatch(
      /outcome=answer rules=number_not_in_fact input_tokens=1000 cached_tokens=0 cache_write_tokens=4000 output_tokens=200 cents=\d/,
    );
    expect(line).not.toMatch(/secret|HbA1c|hba1c|5\.9|Aug|profile/i);
  });

  test("another user's profile or a report of another profile answers 404 with no call and no row", async () => {
    expect((await ask({ question: "What was my HbA1c?" }, ids.bobProfile)).status).toBe(404);
    expect((await ask({ question: "What was my HbA1c?", reportId: ids.otherReport })).status).toBe(
      404,
    );
    expect(store.create).not.toHaveBeenCalled();
    expect(store.rows).toHaveLength(0);
  });

  test("the chat lists newest first, clear chat empties it, and only the owner can flag", async () => {
    store.create.mockResolvedValue(toolUse(good));
    await ask({ question: "First?" });
    await ask({ question: "Second?" });
    const list = (await (await app.request(`/profiles/${ids.profile}/questions`)).json()) as {
      id: string;
      question: string;
    }[];
    expect(list.map(({ question }) => question)).toEqual(["Second?", "First?"]);

    const flagged = await app.request(`/questions/${list[0]!.id}/flag`, { method: "POST" });
    expect(await flagged.json()).toMatchObject({ flagged: true });
    const stolen = await app.request(`/questions/${list[1]!.id}/flag`, {
      method: "POST",
      headers: { "x-user": "bob" },
    });
    expect(stolen.status).toBe(404);
    expect(store.rows.find(({ id }) => id === list[1]!.id)?.flaggedAt).toBeNull();

    const bobList = await app.request(`/profiles/${ids.profile}/questions`, {
      headers: { "x-user": "bob" },
    });
    expect(bobList.status).toBe(404);
    const cleared = await app.request(`/profiles/${ids.profile}/questions`, {
      method: "DELETE",
    });
    expect(cleared.status).toBe(204);
    expect(store.rows).toHaveLength(0);
  });

  test("a Claude error stores the fallback copy and the request still answers", async () => {
    store.create.mockRejectedValueOnce(new Error("network down"));
    const response = await ask({ question: "What was my HbA1c?" });
    expect(response.status).toBe(201);
    expect(await response.json()).toMatchObject({
      refusalKind: "fallback",
      copy: refusalCopy.fallback,
    });
    expect(store.rows).toHaveLength(1);
  });

  test("emergency and flagged questions never go back to Claude as chat history", async () => {
    await ask({ question: "I want to die" });
    store.create.mockResolvedValueOnce(toolUse(good));
    const flagged = (await (await ask({ question: "Flag me?" })).json()) as { id: string };
    await app.request(`/questions/${flagged.id}/flag`, { method: "POST" });
    store.create.mockResolvedValueOnce(toolUse(good));
    await ask({ question: "Kept?" });
    store.create.mockResolvedValueOnce(toolUse(good));
    await ask({ question: "Next?" });

    const body = store.create.mock.calls.at(-1)![0] as Anthropic.MessageCreateParamsNonStreaming;
    const sent = JSON.stringify(body.messages);
    expect(sent).toContain("Question: Kept?");
    expect(sent).not.toContain("I want to die");
    expect(sent).not.toContain("Flag me?");
  });

  test("a profile with no read report refuses with not_in_data and makes no Claude call", async () => {
    store.state.snapshot = { ...snapshot, reports: [], markers: [] };
    const response = await ask({ question: "What was my HbA1c?" });
    expect(await response.json()).toMatchObject({
      refusalKind: "not_in_data",
      copy: refusalCopy.not_in_data,
    });
    expect(store.create).not.toHaveBeenCalled();
  });

  test("five failed answer saves record usage once and pause paid questions", async ({
    onTestFinished,
  }) => {
    const user = "answer-save";
    store.owners[ids.profile] = user;
    store.create.mockResolvedValue(toolUse(good));
    const insert = vi
      .spyOn(store.repo, "insertQuestion")
      .mockRejectedValue(new Error("Save failed"));
    onTestFinished(() => insert.mockRestore());
    const request = () => ask({ question: "What was my HbA1c?" }, ids.profile, user);

    for (let i = 0; i < 5; i++) {
      const response = await request();
      expect(response.status).toBe(500);
      expect.soft(store.spendRepo.insertLostUsage).toHaveBeenCalledTimes(1);
    }
    for (let i = 0; i < 11; i++) {
      const response = await request();
      expect(response.status).toBe(503);
      expect(await response.json()).toMatchObject({ title: unavailableCopy });
    }
    expect(store.create).toHaveBeenCalledTimes(1);
    expect(store.spendRepo.insertLostUsage).toHaveBeenCalledTimes(1);
    for (const [owner, tokens] of store.spendRepo.insertLostUsage.mock.calls) {
      expect(owner).toBe(user);
      expect(tokens).toMatchObject({ inputTokens: 2500, outputTokens: 100 });
    }

    insert.mockRestore();
    const emergency = await ask({ question: "I have chest pain" }, ids.profile, user);
    expect(await emergency.json()).toMatchObject({ refusalKind: "emergency" });
    expect(store.create).toHaveBeenCalledTimes(1);
  });

  test("Deletion during a Claude call retains its usage and returns 401 without a chat entry.", async () => {
    store.create.mockResolvedValueOnce(toolUse(good));
    const insert = vi
      .spyOn(store.repo, "insertQuestion")
      .mockRejectedValueOnce(new AppError(401, "Unauthorized"));
    const cleared = vi.spyOn(store.repo, "insertClearedQuestion");
    try {
      const response = await ask({ question: "What was my HbA1c?" });
      expect(response.status).toBe(401);
      expect(store.rows).toHaveLength(0);
      expect(store.spendRepo.insertLostUsage).not.toHaveBeenCalled();
      expect(cleared).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          usage: expect.objectContaining({ inputTokens: 500, outputTokens: 100 }),
          costCents: expect.any(Number),
        }),
      );
      store.create.mockResolvedValueOnce(toolUse(good));
      expect((await ask({ question: "What was my HbA1c?" })).status).toBe(201);
      expect(store.create).toHaveBeenCalledTimes(2);
    } finally {
      insert.mockRestore();
      cleared.mockRestore();
    }
  });

  test.each(["after the failed insert", "during the Claude call"])(
    "clearing chat %s prevents reuse of the answer",
    async (timing) => {
      const user = timing === "during the Claude call" ? "clear-during" : "clear-after";
      store.owners[ids.profile] = user;
      const request = () => ask({ question: "What was my HbA1c?" }, ids.profile, user);
      const clear = () =>
        app.request(`/profiles/${ids.profile}/questions`, {
          method: "DELETE",
          headers: { "x-user": user },
        });
      const insert = vi
        .spyOn(store.repo, "insertQuestion")
        .mockRejectedValueOnce(new Error("Insert failed"));
      onTestFinished(() => insert.mockRestore());
      store.create.mockResolvedValue(toolUse(good));
      let cleared: Response | undefined;
      if (timing === "during the Claude call") {
        store.create.mockImplementationOnce(async () => {
          cleared = await clear();
          return toolUse(good);
        });
      }

      expect((await request()).status).toBe(500);
      expect(store.create).toHaveBeenCalledTimes(1);
      if (timing === "after the failed insert") cleared = await clear();
      expect(cleared?.status).toBe(204);

      expect((await request()).status).toBe(201);
      expect(store.create).toHaveBeenCalledTimes(2);
    },
  );

  test.each(["report", "episode"])(
    "deleting the %s discards the unsaved answer for its profile",
    async (kind) => {
      const user = `answer-${kind}`;
      const episode = "e3000000-0000-4000-8000-000000000001";
      store.state.snapshot = {
        ...snapshot,
        episodes: [{ id: episode, startedOn: "2026-08-01", endedOn: null, summary: null }],
      };
      store.owners[ids.profile] = user;
      const insert = vi
        .spyOn(store.repo, "insertQuestion")
        .mockRejectedValueOnce(new Error("Offline"));
      onTestFinished(() => insert.mockRestore());
      store.create.mockResolvedValue(toolUse(good));
      const request = () => ask({ question: "What was my HbA1c?" }, ids.profile, user);
      expect((await request()).status).toBe(500);
      expect(store.create).toHaveBeenCalledTimes(1);

      if (kind === "episode") purgePendingSaves(episode);
      else purgePendingSaves(ids.report, `reports:${ids.profile}`);
      expect((await request()).status).toBe(201);
      expect(store.create).toHaveBeenCalledTimes(2);
    },
  );

  test("a retry stores the paid answer without calling Claude again after a failed insert", async ({
    onTestFinished,
  }) => {
    store.create.mockResolvedValue(toolUse(good));
    const insert = vi
      .spyOn(store.repo, "insertQuestion")
      .mockRejectedValueOnce(new Error("Insert failed"));
    onTestFinished(() => {
      insert.mockRestore();
    });
    const body = {
      question: "What was my HbA1c?",
      reportId: ids.report,
      questionId: "e2000000-0000-4000-8000-000000000001",
    };

    expect((await ask(body)).status).toBe(500);
    expect(store.rows).toHaveLength(0);
    expect(store.create).toHaveBeenCalledTimes(1);

    store.owners[ids.bobProfile] = "alice";
    const intro = pendingSave("intro", ids.bobProfile);
    intro.keep("paid", "alice", ids.bobProfile, `reports:${ids.bobProfile}`);
    const clear = await app.request(`/profiles/${ids.bobProfile}/questions`, { method: "DELETE" });
    expect(clear.status).toBe(204);
    expect(intro.value).toBe("paid");
    intro.drop();
    purgePendingSaves(ids.otherReport, `reports:${ids.bobProfile}`);
    const retry = await ask(body);

    expect(store.create).toHaveBeenCalledTimes(1);
    expect(retry.status).toBe(201);
    expect(await retry.json()).toMatchObject({ id: body.questionId });
    expect(store.rows).toHaveLength(1);
    expect(store.rows[0]).toMatchObject({
      answer: { sentences: [{ text: good.sentences[0]!.text }] },
      costCents: 0,
      charged: true,
    });
    expect(store.rows[0]).not.toHaveProperty("usage");
    expect(store.spendRepo.insertLostUsage).toHaveBeenCalledExactlyOnceWith(
      "alice",
      expect.objectContaining({ inputTokens: 2500, outputTokens: 100 }),
      undefined,
    );
  });

  test.each(["rejected", "thrown"])(
    "a failed insert reuses a paid fallback only when the call returned (%s)",
    async (outcome) => {
      store.owners[ids.profile] = outcome;
      const insert = vi
        .spyOn(store.repo, "insertQuestion")
        .mockRejectedValueOnce(new Error("Insert failed"));
      onTestFinished(() => insert.mockRestore());
      if (outcome === "rejected") {
        store.create
          .mockResolvedValueOnce(toolUse(invented))
          .mockResolvedValueOnce(toolUse(invented));
      } else {
        store.create.mockRejectedValueOnce(new Error("Network down"));
      }
      store.create.mockResolvedValue(toolUse(good));
      const request = () => ask({ question: "What was my HbA1c?" }, ids.profile, outcome);
      expect((await request()).status).toBe(500);
      expect(store.create).toHaveBeenCalledTimes(outcome === "rejected" ? 2 : 1);

      expect((await request()).status).toBe(201);
      expect(store.create).toHaveBeenCalledTimes(2);
      expect(store.rows[0]?.refusalKind).toBe(outcome === "rejected" ? "fallback" : null);
    },
  );

  test("a failed insert answers 500 and logs only the error code, never the question", async () => {
    const lines: string[] = [];
    const spy = vi.spyOn(console, "error").mockImplementation((...args) => {
      lines.push(args.map(String).join(" "));
    });
    const insert = store.repo.insertQuestion;
    store.repo.insertQuestion = async () => {
      throw Object.assign(new Error('insert failed params: ["My secret question?"]'), {
        cause: { code: "22021" },
      });
    };
    const response = await ask({ question: "I want to die" });
    store.repo.insertQuestion = insert;
    spy.mockRestore();
    expect(response.status).toBe(500);
    expect(lines.join("\n")).toContain("assistant insert failed code=22021");
    expect(lines.join("\n")).not.toContain("secret");
  });

  test("a question with a NUL character answers 400", async () => {
    expect((await ask({ question: "What was my\u0000 HbA1c?" })).status).toBe(400);
  });

  test("an emergency question with a report id of another profile still gets the emergency copy", async () => {
    const response = await ask({ question: "I have chest pain", reportId: ids.otherReport });
    expect(response.status).toBe(201);
    expect(await response.json()).toMatchObject({ refusalKind: "emergency", focusReportId: null });
  });

  test("a question of only zero-width characters answers 400", async () => {
    expect((await ask({ question: "\u200B\u200B" })).status).toBe(400);
  });

  test("a focus report deleted during the call stores the question with no focus", async () => {
    const insert = store.repo.insertQuestion;
    let calls = 0;
    store.repo.insertQuestion = async (row) => {
      calls++;
      if (row.focusReportId) {
        throw Object.assign(new Error("fk"), { cause: { code: "23503" } });
      }
      return insert(row);
    };
    store.create.mockResolvedValueOnce(toolUse(good));
    const response = await ask({ question: "What was my HbA1c?", reportId: ids.report });
    store.repo.insertQuestion = insert;
    expect(response.status).toBe(201);
    expect(await response.json()).toMatchObject({ focusReportId: null });
    expect(calls).toBe(2);
    expect(store.spendRepo.insertLostUsage).not.toHaveBeenCalled();
  });
});
