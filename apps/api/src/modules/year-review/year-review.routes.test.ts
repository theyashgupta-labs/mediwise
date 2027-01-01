import Anthropic from "@anthropic-ai/sdk";
import { setImmediate } from "node:timers/promises";
import { format } from "node:util";
import { Hono } from "hono";
import { beforeEach, describe, expect, onTestFinished, test, vi } from "vitest";
import { env } from "../../config/env.js";
import { handleError } from "../../common/problem.js";
import type { AuthEnv } from "../../middleware/auth.js";
import { addUnrecordedCall, stepUsage } from "../extraction/index.js";
import { meRoutes } from "../me/index.js";
import { profilesRoutes } from "../profiles/index.js";
import { reportsRoutes } from "../reports/index.js";
import {
  atClaudeFailureLimit,
  recordClaudeFailure,
  runPaidCall,
  userCostCentsLastDay,
} from "../spend/index.js";
import { trendsRoutes } from "../trends/index.js";
import { currentYearReviewIntroHash, yearReviewRoutes } from "./index.js";

const profileId = vi.hoisted(() => "5f0c6a8e-6c1a-4a39-9c43-2c1f7c3e2a10");

const store = vi.hoisted(() => {
  type Report = {
    id: string;
    collectedAt: string;
    score: number;
    labName: string | null;
    fileLabs?: string[];
    coverage?: number;
  };
  type Row = {
    reportId: string;
    markerKey: string;
    value: number | null;
    valueText?: string;
    source?: "study";
    performedAt?: string | null;
    unit: string | null;
    status: "optimal" | "watch" | "risk" | null;
    calibratedLow?: number | null;
    calibratedHigh?: number | null;
  };
  const reports: Report[] = [];
  const jobs: { userId?: string; outputTokens: number }[] = [];
  const drafts: string[] = [];
  const rows: Row[] = [];
  type Intro = { hash: string; sentences: string[] | null };
  const intros = new Map<string, Intro & { owner: string; reportIds: string[] }>();
  const profiles = new Set<string>();
  const account = { owner: "alice", isSelf: true };
  const owned = (owner: string, id: string) => owner === account.owner && profiles.has(id);
  const done = (owner: string, id: string) =>
    owned(owner, id) ? [...reports].sort((a, b) => a.collectedAt.localeCompare(b.collectedAt)) : [];
  return {
    reports,
    failedSaves: 0,
    rows,
    intros,
    profiles,
    signIns: new Set<string>(),
    account,
    drafts,
    countDraftsLastDay: vi.fn(
      async (userId: string) => drafts.filter((owner) => owner === userId).length,
    ),
    jobs,
    listJobsThisMonth: async () => structuredClone(jobs),
    create: vi.fn(),
    profilesRepo: {
      findProfileById: async (owner: string, id: string) =>
        owned(owner, id) ? { id, isSelf: account.isSelf } : undefined,
      deleteProfile: async (_owner: string, id: string) => profiles.delete(id),
    },
    trendsRepo: {
      listDoneReports: async (owner: string, id: string) =>
        done(owner, id).map((report) => ({
          ...report,
          labNames: [...(report.labName ? [report.labName] : []), ...(report.fileLabs ?? [])],
          createdAt: new Date(`${report.collectedAt}T00:00:00Z`),
          tier: "gold" as const,
        })),
      listMarkerRows: async (owner: string, id: string) => {
        const ids = new Set(done(owner, id).map((report) => report.id));
        return rows
          .filter((row) => ids.has(row.reportId))
          .map((row) => ({
            valueText: null,
            calibratedLow: null,
            calibratedHigh: null,
            labName: null,
            ...row,
          }));
      },
    },
    repo: {
      findIntro: async (id: string) => intros.get(id) ?? null,
      saveIntro: async (id: string, intro: Intro, owner: string, reportIds: string[]) => {
        if (store.failedSaves > 0) {
          store.failedSaves--;
          throw new Error("Save failed");
        }
        if (!owned(owner, id)) return;
        const present = reports.filter((report) => reportIds.includes(report.id));
        if (present.length !== reportIds.length) return;
        intros.set(id, structuredClone({ ...intro, owner, reportIds }));
      },
    },
  };
});

vi.mock("../me/me.repo.js", () => ({
  deleteAllByOwner: async (owner: string) => {
    if (owner === store.account.owner) store.profiles.clear();
  },
  exportByOwner: async (owner: string) => ({
    data: {
      episodes: [],
      profiles:
        owner === store.account.owner
          ? [...store.profiles].map((id) => ({ id, yearReviewIntro: store.intros.get(id) ?? null }))
          : [],
    },
    files: [],
  }),
}));
vi.mock("../../lib/supabase.js", () => ({
  supabase: {
    auth: {
      admin: {
        deleteUser: async (id: string) => {
          store.signIns.delete(id);
          return { error: null };
        },
      },
    },
  },
}));
vi.mock("../storage-deletions/storage-deletions.repo.js", () => ({
  listRemovablePaths: async () => [],
}));
vi.mock("../reports/reports.repo.js", () => ({
  findReportById: async (owner: string, id: string) => {
    const report = store.reports.find((row) => row.id === id);
    if (report && (await store.profilesRepo.findProfileById(owner, profileId))) {
      return { ...report, profileId, status: "done" };
    }
  },
  deleteReport: async (owner: string, id: string) => {
    if (!(await store.profilesRepo.findProfileById(owner, profileId))) return { deletedCount: 0 };
    const index = store.reports.findIndex((row) => row.id === id);
    return { deletedCount: index < 0 ? 0 : store.reports.splice(index, 1).length };
  },
}));
vi.mock("../profiles/profiles.repo.js", () => store.profilesRepo);
vi.mock("../trends/trends.repo.js", () => store.trendsRepo);
vi.mock("./year-review.repo.js", () => store.repo);
vi.mock("../links/links.repo.js", () => ({
  listProfileLinks: async () => [],
  listLinks: async () => [],
  listReportsAfter: async () => [],
  listVisitDates: async () => [],
}));
vi.mock("../../lib/anthropic.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../lib/anthropic.js")>()),
  anthropic: { messages: { create: store.create } },
}));
vi.mock("../spend/spend.repo.js", () => ({
  countDraftsLastDay: store.countDraftsLastDay,
  deleteUsageEstimate: vi.fn(),
  insertLostUsage: async (
    userId: string,
    tokens: { outputTokens: number; draft?: true; estimate?: true },
  ) => {
    if (tokens.estimate) return;
    if (tokens.draft) store.drafts.push(userId);
    store.jobs.push(structuredClone({ userId, ...tokens }));
  },
  listJobsThisMonth: store.listJobsThisMonth,
  listUserJobsLastDay: async (userId: string) => store.jobs.filter((job) => job.userId === userId),
  listUserJobsLast30Days: async (userId: string) =>
    store.jobs.filter((job) => job.userId === userId),
  listUserQuestionsLast30Days: async () => [],
  listQuestionsThisMonth: async () => [],
}));

type Reading = { value: number; status: string; date: string };
type Review = {
  from: string;
  to: string;
  reportCount: number;
  labCount: number;
  score: { from: number | null; to: number | null };
  moved: { markerKey: string; direction?: string; from: Reading; to: Reading }[];
  stillAtRisk: { markerKey: string; from: Reading; to: Reading }[];
  measuredOnce: ({ markerKey: string } & Reading)[];
  intro: string[] | null;
  conflicts?: {
    markerKey: string;
    days: { date: string; readings: { value: number }[] }[];
  }[];
};

const app = new Hono<AuthEnv>()
  .use(async (c, next) => {
    c.set("userId", c.req.header("x-user") ?? "alice");
    await next();
  })
  .route("/me", meRoutes)
  .route("/profiles", profilesRoutes)
  .route("/reports", reportsRoutes)
  .route("/trends", trendsRoutes)
  .route("/profiles", yearReviewRoutes);
app.onError(handleError);

async function getReview(user = "alice") {
  const res = await app.request(`/profiles/${profileId}/year-review`, {
    headers: { "x-user": user },
  });
  return { status: res.status, body: (await res.json()) as Review };
}

async function writeIntro(user = "alice", id = profileId) {
  const res = await app.request(`/profiles/${id}/year-review/intro`, {
    method: "POST",
    headers: { "x-user": user },
  });
  return { status: res.status, body: (await res.json()) as Review };
}

function intro(sentences: { text: string; citedKeys: string[] }[]) {
  return {
    content: [{ type: "tool_use", id: "toolu_1", name: "write_intro", input: { sentences } }],
    stop_reason: "tool_use",
    usage: { input_tokens: 900, output_tokens: 80 },
  };
}

const goodIntro = [
  { text: "Your score went from 80 to 86 across three reports.", citedKeys: [] },
  { text: "LDL cholesterol moved from risk to watch status.", citedKeys: ["ldl_cholesterol"] },
];
const engineText = [
  "This review covers 3 reports from 2 labs.",
  "Your score went from 80 to 86.",
  "1 marker moved to a better status.",
  "2 markers got worse.",
  "1 marker kept risk status.",
];

function marker(reportId: string, markerKey: string, value: number, status: string, unit = "") {
  store.rows.push({ reportId, markerKey, value, unit, status } as (typeof store.rows)[number]);
}

beforeEach(() => {
  store.reports.splice(0);
  store.rows.splice(0);
  store.intros.clear();
  store.signIns.clear();
  store.profiles.clear();
  store.account.owner = "alice";
  store.account.isSelf = true;
  store.profiles.add(profileId);
  store.drafts.length = 0;
  store.countDraftsLastDay.mockReset();
  store.jobs.length = 0;
  store.failedSaves = 0;
  store.create.mockReset();
  store.create.mockResolvedValue(intro(goodIntro));
  store.reports.push(
    { id: "r0", collectedAt: "2023-01-15", score: 50, labName: "Moon Labs" },
    { id: "r1", collectedAt: "2024-03-09", score: 80, labName: "Sunrise Diagnostics" },
    { id: "r2", collectedAt: "2024-09-01", score: 82, labName: "Moon Labs" },
    { id: "r3", collectedAt: "2025-03-29", score: 86, labName: "sunrise diagnostics " },
  );
  marker("r1", "ldl_cholesterol", 160, "risk", "mg/dL");
  marker("r3", "ldl_cholesterol", 120, "watch", "mg/dL");
  marker("r1", "vitamin_d", 24, "watch", "ng/mL");
  marker("r3", "vitamin_d", 15, "risk", "ng/mL");
  marker("r1", "hba1c", 6.6, "risk", "%");
  marker("r2", "hba1c", 6.1, "watch", "%");
  marker("r3", "hba1c", 6.7, "risk", "%");
  marker("r1", "tsh", 2.1, "optimal", "µIU/mL");
  marker("r3", "tsh", 2.4, "optimal", "µIU/mL");
  marker("r3", "ferritin", 40, "optimal", "ng/mL");
  marker("r0", "vitamin_b12", 150, "risk", "pg/mL");
  marker("r3", "vitamin_b12", 400, "optimal", "pg/mL");
});

describe("window", () => {
  test("the window ends at the latest report and starts 13 months before it", async () => {
    const { status, body } = await getReview();
    expect(status).toBe(200);
    expect(body).toMatchObject({
      from: "2024-03-09",
      to: "2025-03-29",
      reportCount: 3,
      labCount: 2,
      score: { from: 80, to: 86 },
    });
  });

  test("the lab of a study file in a report counts as one more lab", async () => {
    store.reports[3]!.fileLabs = ["Lakeview Imaging"];
    expect((await getReview()).body.labCount).toBe(3);
  });

  test("a report on the first day of the window counts and a report one day earlier does not", async () => {
    store.reports[1]!.collectedAt = "2024-02-29";
    expect((await getReview()).body.from).toBe("2024-02-29");
    store.reports[1]!.collectedAt = "2024-02-28";
    expect((await getReview()).body).toMatchObject({ from: "2024-09-01", reportCount: 2 });
  });

  test("a marker with one value in the window has no trend, even with an older value", async () => {
    const { body } = await getReview();
    expect(body.measuredOnce.map(({ markerKey }) => markerKey)).toEqual([
      "vitamin_b12",
      "ferritin",
    ]);
    expect(body.measuredOnce[0]).toMatchObject({
      value: 400,
      status: "optimal",
      date: "2025-03-29",
    });
  });
});

describe("band movement", () => {
  test("a marker whose first and last status differ moved, with its direction and both values", async () => {
    const { body } = await getReview();
    expect(body.moved).toEqual([
      expect.objectContaining({
        markerKey: "ldl_cholesterol",
        direction: "improved",
        from: { value: 160, status: "risk", date: "2024-03-09" },
        to: { value: 120, status: "watch", date: "2025-03-29" },
      }),
      expect.objectContaining({
        markerKey: "vitamin_d",
        direction: "worsened",
        from: { value: 24, status: "watch", date: "2024-03-09" },
        to: { value: 15, status: "risk", date: "2025-03-29" },
      }),
    ]);
  });

  test("a marker at risk at the start and the end is still at risk, whatever happened between", async () => {
    const { body } = await getReview();
    expect(body.stillAtRisk).toEqual([
      expect.objectContaining({
        markerKey: "hba1c",
        direction: "worsened",
        from: { value: 6.6, status: "risk", date: "2024-03-09" },
        to: { value: 6.7, status: "risk", date: "2025-03-29" },
      }),
    ]);
  });

  test("a marker that stays optimal is in no list", async () => {
    const { body } = await getReview();
    const keys = [...body.moved, ...body.stillAtRisk, ...body.measuredOnce].map(
      ({ markerKey }) => markerKey,
    );
    expect(keys).not.toContain("tsh");
  });
});

test("the score compares the broadest panels and leaves out a glucose-only report", async () => {
  store.reports.push({
    id: "r5",
    collectedAt: "2025-04-05",
    score: 50,
    labName: "Moon Labs",
    coverage: 6,
  });
  const { body } = await getReview();
  expect(body.score).toEqual({ from: 80, to: 86 });
  expect(body.reportCount).toBe(4);
});

describe("not found", () => {
  test("a profile with one report in the window answers 404", async () => {
    store.reports.splice(1, 2);
    expect((await getReview()).status).toBe(404);
  });

  test("two reports of the same collection date are one visit and answer 404", async () => {
    store.reports.splice(0, 3, { id: "r4", collectedAt: "2025-03-29", score: 85, labName: null });
    expect((await getReview()).status).toBe(404);
  });

  test("another user's profile answers 404", async () => {
    expect((await getReview("mallory")).status).toBe(404);
    expect((await writeIntro("mallory")).status).toBe(404);
    expect(store.create).not.toHaveBeenCalled();
  });
});

describe("read", () => {
  test("a review with no intro yet answers intro null and makes no Claude call", async () => {
    const { status, body } = await getReview();
    expect(status).toBe(200);
    expect(body.intro).toBeNull();
    expect(body.reportCount).toBe(3);
    expect(store.create).not.toHaveBeenCalled();
    expect(await getReview()).toMatchObject({ status: 200, body: { intro: null } });
    expect(store.create).not.toHaveBeenCalled();

    const paid = goodIntro.map(({ text }) => text);
    expect(await writeIntro()).toMatchObject({ status: 200, body: { intro: paid } });
    expect(await getReview()).toMatchObject({ status: 200, body: { intro: paid } });
    expect(store.create).toHaveBeenCalledTimes(1);

    store.reports.push({ id: "r5", collectedAt: "2025-09-01", score: 88, labName: "Moon Labs" });
    expect(await getReview()).toMatchObject({ status: 200, body: { intro: null } });
    expect(store.create).toHaveBeenCalledTimes(1);
  });

  test("a written intro comes back on the next read with no Claude call", async () => {
    await writeIntro();
    store.create.mockClear();
    expect((await getReview()).body.intro).toEqual(goodIntro.map(({ text }) => text));
    expect(store.create).not.toHaveBeenCalled();
  });

  test("a rejected intro reads as the engine text with no Claude call", async () => {
    store.create.mockResolvedValue(intro([{ text: "Bad; sentence.", citedKeys: [] }]));
    await writeIntro();
    store.create.mockClear();
    expect((await getReview()).body.intro).toEqual(engineText);
    expect(store.create).not.toHaveBeenCalled();
  });

  test("an intro of older review facts reads as null after a new report, with no Claude call", async () => {
    await writeIntro();
    store.create.mockClear();
    store.reports.push({ id: "r5", collectedAt: "2025-09-01", score: 88, labName: "Moon Labs" });
    expect((await getReview()).body.intro).toBeNull();
    expect(store.create).not.toHaveBeenCalled();
  });
});

describe("intro", () => {
  test.each(["success", "another 503"])(
    "the intro uses one draft and counts both calls after a 503 followed by %s",
    async (outcome) => {
      const user = `intro-503-${outcome}`;
      store.account.owner = user;
      for (let i = 0; i < 4; i++) recordClaudeFailure(user);
      const failed = outcome === "another 503";
      const error = new Anthropic.APIError(503, {}, "Busy", new Headers());
      store.create.mockRejectedValueOnce(error);
      if (failed) store.create.mockRejectedValueOnce(error);

      const { status, body } = await writeIntro(user);
      expect(status).toBe(200);
      if (failed) {
        expect(body.intro).toEqual(engineText);
        expect(store.intros.size).toBe(0);
      } else {
        expect(body.intro).toEqual(goodIntro.map(({ text }) => text));
      }
      expect(store.create).toHaveBeenCalledTimes(2);
      expect(store.create.mock.calls[1]).toEqual(store.create.mock.calls[0]);
      expect(store.drafts).toEqual([user]);
      const narrative = stepUsage(env.ANTHROPIC_NARRATIVE_MODEL);
      addUnrecordedCall(narrative, store.create.mock.calls[0]![0]);
      if (failed) addUnrecordedCall(narrative, store.create.mock.calls[1]![0]);
      else Object.assign(narrative, { inputTokens: 900, outputTokens: 80 });
      expect(store.jobs).toMatchObject([{ userId: user, draft: true, usage: { narrative } }]);
      expect(atClaudeFailureLimit(user)).toBe(failed);
    },
  );

  test("the twentieth intro stays cached and a new intro gets unsaved engine text", async () => {
    store.drafts.push(...Array<string>(19).fill("alice"));
    const paid = goodIntro.map(({ text }) => text);
    expect((await writeIntro()).body.intro).toEqual(paid);
    expect(store.drafts).toHaveLength(20);
    expect((await writeIntro()).body.intro).toEqual(paid);

    const other = "5f0c6a8e-6c1a-4a39-9c43-2c1f7c3e2a11";
    store.profiles.add(other);
    expect(await writeIntro("alice", other)).toMatchObject({
      status: 200,
      body: { intro: engineText },
    });
    expect(store.intros.has(other)).toBe(false);
    expect(store.create).toHaveBeenCalledOnce();
    expect(store.jobs).toHaveLength(1);
  });

  test("a refused twentieth intro leaves no cache or budget for another call", async () => {
    store.account.owner = "refused";
    store.drafts.push(...Array<string>(19).fill("refused"));
    store.create.mockResolvedValueOnce({
      stop_reason: "refusal",
      content: [],
      usage: { input_tokens: 500, output_tokens: 10 },
    });
    expect((await writeIntro("refused")).body.intro).toEqual(engineText);
    expect((await writeIntro("refused")).body.intro).toEqual(engineText);
    expect(store.create).toHaveBeenCalledOnce();
    expect(store.intros.size).toBe(0);
  });

  test("the intro save checks only the report IDs in the review window", async () => {
    const sentences = goodIntro.map(({ text }) => text);
    const cases = [
      { missing: "r0", expected: sentences },
      {
        missing: "r1",
        expected: [
          "This review covers 2 reports from 2 labs.",
          "Your score went from 82 to 86.",
          "1 marker got worse.",
        ],
      },
      {
        missing: "r2",
        expected: [
          "This review covers 2 reports from 1 lab.",
          "Your score went from 80 to 86.",
          "1 marker moved to a better status.",
          "2 markers got worse.",
          "1 marker kept risk status.",
        ],
      },
      {
        missing: "r3",
        expected: [
          "This review covers 2 reports from 2 labs.",
          "Your score went from 80 to 82.",
          "1 marker moved to a better status.",
        ],
      },
    ];
    for (const { missing, expected } of cases) {
      store.intros.clear();
      const reports = [...store.reports];
      store.create.mockImplementationOnce(async () => {
        store.reports.splice(
          reports.findIndex(({ id }) => id === missing),
          1,
        );
        return intro(goodIntro);
      });
      const { status, body } = await writeIntro();
      expect(status).toBe(200);
      expect(body.intro).toEqual(expected);
      if (missing !== "r0") {
        for (const sentence of sentences) {
          expect(body.intro).not.toContain(sentence);
        }
      }
      store.reports.splice(0, store.reports.length, ...reports);
      const cached = missing === "r0" ? sentences : null;
      expect(await getReview()).toMatchObject({ status: 200, body: { intro: cached } });
      if (cached) {
        expect(await store.repo.findIntro(profileId)).toMatchObject({
          owner: "alice",
          reportIds: ["r1", "r2", "r3"],
          sentences,
        });
      }
    }
    expect(store.create).toHaveBeenCalledTimes(4);
  });

  test("five failed saves keep the paid intros and pause further calls", async () => {
    store.account.owner = "intro-save";
    store.failedSaves = 5;

    const paid = goodIntro.map(({ text }) => text);
    for (let i = 0; i < 6; i++) {
      const { status, body } = await writeIntro(store.account.owner);
      expect(status).toBe(200);
      expect(body.intro).toEqual(paid);
      if (i === 4) {
        expect((await getReview(store.account.owner)).body.intro).toBeNull();
      }
    }
    expect((await getReview(store.account.owner)).body.intro).toEqual(paid);
    store.reports[3]!.score = 87;
    const changed = await writeIntro(store.account.owner);
    expect(changed.body.intro).toContain("Your score went from 80 to 87.");
    expect(store.create).toHaveBeenCalledTimes(1);
    expect(await store.listJobsThisMonth()).toMatchObject([
      { userId: store.account.owner, outputTokens: 80, draft: true },
    ]);
    await expect(userCostCentsLastDay(store.account.owner)).resolves.toBeGreaterThan(0);
    await expect(userCostCentsLastDay("bob")).resolves.toBe(0);
  });

  test("two rejected intros log both problems in order and return the engine text", async ({
    onTestFinished,
  }) => {
    const lines: string[] = [];
    const warn = vi.spyOn(console, "warn").mockImplementation((...args) => {
      lines.push(format(...args));
    });
    onTestFinished(() => {
      warn.mockRestore();
    });
    store.create
      .mockResolvedValueOnce(intro([{ text: "TSH stayed optimal.", citedKeys: ["tsh"] }]))
      .mockResolvedValueOnce(
        intro([
          { text: "Your score rose; LDL cholesterol improved.", citedKeys: ["ldl_cholesterol"] },
        ]),
      );

    const { body } = await writeIntro();

    expect(store.create).toHaveBeenCalledTimes(2);
    const retry = store.create.mock.calls[1]![0].messages[0].content[1].text as string;
    expect(retry).toBe(
      "Write the intro for this year in review with the write_intro tool.\n\n" +
        "We rejected your previous write_intro call:\n" +
        '- "TSH stayed optimal." It cites "tsh", which is not in this report.\n' +
        "Call it again and fix every problem.",
    );
    expect(body.intro).toEqual(engineText);
    expect(lines).toEqual(["Year review intro rejected twice [ 'unknown_key', 'semicolon' ]"]);
    expect(lines.join("\n")).not.toMatch(/tsh|ldl_cholesterol|LDL cholesterol/i);
  });

  test("an intro that passes the validator is returned and cites only review markers", async () => {
    const { body } = await writeIntro();
    expect(body.intro).toEqual(goodIntro.map(({ text }) => text));
    const facts = store.create.mock.calls[0]![0].messages[0].content[0].text as string;
    expect(facts).toContain("ldl_cholesterol | LDL cholesterol");
    expect(facts).not.toContain("tsh");
  });

  test("an intro rejected twice falls back to the engine text", async () => {
    store.create.mockResolvedValue(
      intro([
        { text: "Your score rose; LDL cholesterol improved.", citedKeys: ["ldl_cholesterol"] },
      ]),
    );
    const { body } = await writeIntro();
    expect(store.create).toHaveBeenCalledTimes(2);
    expect(body.intro).toEqual(engineText);
  });

  test("a sentence that names a marker outside the review is rejected and the retry is kept", async () => {
    store.create
      .mockResolvedValueOnce(intro([{ text: "TSH stayed optimal.", citedKeys: ["tsh"] }]))
      .mockResolvedValueOnce(intro(goodIntro));
    const { body } = await writeIntro();
    const retry = store.create.mock.calls[1]![0].messages[0].content[1].text as string;
    expect(retry).toContain('cites "tsh", which is not in this report');
    expect(body.intro).toEqual(goodIntro.map(({ text }) => text));
  });

  test("a sentence over 20 words is rejected", async () => {
    const long = Array.from({ length: 21 }, () => "word").join(" ");
    store.create.mockResolvedValue(intro([{ text: long, citedKeys: [] }]));
    expect((await writeIntro()).body.intro).toEqual(engineText);
  });

  test("a failed Claude call falls back to the engine text and caches nothing", async () => {
    store.create.mockRejectedValueOnce(new Error("overloaded"));
    expect(await writeIntro()).toMatchObject({ status: 200, body: { intro: engineText } });
    expect(store.intros.size).toBe(0);
    expect(await getReview()).toMatchObject({ status: 200, body: { intro: null } });
    const sentences = goodIntro.map(({ text }) => text);
    expect(await writeIntro()).toMatchObject({ status: 200, body: { intro: sentences } });
    expect(await getReview()).toMatchObject({ status: 200, body: { intro: sentences } });
    expect(store.create).toHaveBeenCalledTimes(2);
  });
});

describe("cache", () => {
  test.each(["profile", "account"])("deleting the %s discards the unsaved intro", async (scope) => {
    const user = `delete-${scope}`;
    store.account.owner = user;
    store.signIns.add(user);
    store.signIns.add("bob");
    store.account.isSelf = scope === "account";
    const save = vi.spyOn(store.repo, "saveIntro").mockRejectedValueOnce(new Error("Offline"));
    try {
      expect((await writeIntro(user)).status).toBe(200);
      expect(store.create).toHaveBeenCalledTimes(1);
      expect(await store.repo.findIntro(profileId)).toBeNull();

      const response = await app.request(scope === "account" ? "/me" : `/profiles/${profileId}`, {
        method: "DELETE",
        headers: { "x-user": user, "Content-Type": "application/json" },
        body: scope === "account" ? JSON.stringify({ confirm: "DELETE" }) : undefined,
      });
      expect(response.status).toBe(204);
      expect(await getReview(user)).toMatchObject({ status: 404 });
      expect(await store.profilesRepo.findProfileById(user, profileId)).toBeUndefined();
      expect(store.signIns).toEqual(new Set(scope === "account" ? ["bob"] : [user, "bob"]));

      store.signIns.add(user);
      store.profiles.add(profileId);
      expect((await writeIntro(user)).status).toBe(200);
      expect(store.create).toHaveBeenCalledTimes(2);
    } finally {
      save.mockRestore();
    }
  });

  test("deleting a report discards the unsaved intro for its profile", async () => {
    const user = "intro-report";
    store.account.owner = user;
    const report = store.reports[3]!;
    report.id = "e1000000-0000-4000-8000-000000000003";
    for (const row of store.rows) {
      if (row.reportId === "r3") row.reportId = report.id;
    }
    store.failedSaves = 1;
    expect(await writeIntro(user)).toMatchObject({
      status: 200,
      body: { intro: goodIntro.map(({ text }) => text) },
    });
    expect(await getReview(user)).toMatchObject({ status: 200, body: { intro: null } });
    expect(store.create).toHaveBeenCalledTimes(1);

    const remove = () =>
      app.request(`/reports/${report.id}`, { method: "DELETE", headers: { "x-user": user } });
    expect((await remove()).status).toBe(204);
    expect((await remove()).status).toBe(404);

    store.reports.push(report);
    const fresh = [goodIntro[0]!];
    store.create.mockResolvedValueOnce(intro(fresh));
    const sentences = fresh.map(({ text }) => text);
    expect(await writeIntro(user)).toMatchObject({ status: 200, body: { intro: sentences } });
    expect(await getReview(user)).toMatchObject({ status: 200, body: { intro: sentences } });
    expect(store.create).toHaveBeenCalledTimes(2);
  });

  test("a retry saves the intro without calling Claude again after a failed save", async ({
    onTestFinished,
  }) => {
    store.drafts.push(...Array<string>(19).fill("alice"));
    const save = vi.spyOn(store.repo, "saveIntro").mockRejectedValueOnce(new Error("Save failed"));
    onTestFinished(() => {
      save.mockRestore();
    });

    const sentences = goodIntro.map(({ text }) => text);
    expect(await writeIntro()).toMatchObject({ status: 200, body: { intro: sentences } });
    expect(await store.repo.findIntro(profileId)).toBeNull();
    expect(await getReview()).toMatchObject({ status: 200, body: { intro: null } });
    expect(store.create).toHaveBeenCalledTimes(1);

    const retry = await writeIntro();

    expect(store.create).toHaveBeenCalledTimes(1);
    expect(retry).toMatchObject({ status: 200, body: { intro: sentences } });
    expect(await getReview()).toMatchObject({ status: 200, body: { intro: sentences } });
    expect(await store.listJobsThisMonth()).toMatchObject([{ userId: "alice", outputTokens: 80 }]);
    await expect(userCostCentsLastDay("alice")).resolves.toBeGreaterThan(0);
    await expect(userCostCentsLastDay("bob")).resolves.toBe(0);
    expect(store.create).toHaveBeenCalledTimes(1);
  });

  test("the monthly cap still permits a retry to save a paid rejection", async () => {
    const user = "rejected";
    store.account.owner = user;
    store.create.mockResolvedValue(intro([{ text: "Bad; sentence.", citedKeys: [] }]));
    store.failedSaves = 1;

    expect((await writeIntro(user)).body.intro).toEqual(engineText);
    expect(store.intros.size).toBe(0);
    const cost = await userCostCentsLastDay(user);
    expect(cost).toBeGreaterThan(0);
    store.jobs.push({ outputTokens: env.CLAUDE_MONTHLY_CAP_CENTS * 1000 });
    expect((await writeIntro(user)).body.intro).toEqual(engineText);
    expect(store.intros.get(profileId)?.sentences).toBeNull();
    expect(await getReview(user)).toMatchObject({ status: 200, body: { intro: engineText } });

    store.jobs.pop();
    expect(await writeIntro(user)).toMatchObject({ status: 200, body: { intro: engineText } });
    expect(store.create).toHaveBeenCalledTimes(2);
    await expect(userCostCentsLastDay(user)).resolves.toBe(cost);
  });

  test("changed facts need a new call after an intro save fails", async ({ onTestFinished }) => {
    store.account.owner = "changed";
    const save = vi.spyOn(store.repo, "saveIntro").mockRejectedValueOnce(new Error("Offline"));
    onTestFinished(() => save.mockRestore());

    await writeIntro(store.account.owner);
    store.reports[3]!.score = 87;
    await writeIntro(store.account.owner);
    expect(store.create).toHaveBeenCalledTimes(2);
  });

  test("an unsaved intro expires after an hour", async ({ onTestFinished }) => {
    vi.useFakeTimers();
    store.account.owner = "expired";
    const save = vi.spyOn(store.repo, "saveIntro").mockRejectedValueOnce(new Error("Offline"));
    onTestFinished(() => {
      save.mockRestore();
      vi.useRealTimers();
    });

    await writeIntro(store.account.owner);
    vi.advanceTimersByTime(3_600_000);
    await writeIntro(store.account.owner);
    expect(store.create).toHaveBeenCalledTimes(2);
  });

  test("a second write uses the cached intro and makes no Claude call", async () => {
    await writeIntro();
    const { body } = await writeIntro();
    expect(store.create).toHaveBeenCalledTimes(1);
    expect(body.intro).toEqual(goodIntro.map(({ text }) => text));
  });

  test("a rejected intro is cached, so a second write makes no Claude call either", async () => {
    store.create.mockResolvedValue(intro([{ text: "Bad; sentence.", citedKeys: [] }]));
    await writeIntro();
    const { body } = await writeIntro();
    expect(store.create).toHaveBeenCalledTimes(2);
    expect(body.intro).toEqual(engineText);
  });

  test("a new report changes the review facts and writes a new intro", async () => {
    await writeIntro();
    store.reports.push({ id: "r5", collectedAt: "2025-09-01", score: 88, labName: "Moon Labs" });
    marker("r5", "ldl_cholesterol", 99, "optimal", "mg/dL");
    await writeIntro();
    expect(store.create).toHaveBeenCalledTimes(2);
  });
});

function annualReading(
  reportId: string,
  value: number,
  status: (typeof store.rows)[number]["status"],
  unit: string,
  markerKey = "hemoglobin",
) {
  return {
    reportId,
    markerKey,
    unit,
    value,
    status,
    calibratedLow: status && markerKey === "hemoglobin" ? 13 : null,
    calibratedHigh: status ? (markerKey === "hemoglobin" ? 17 : 15) : null,
  };
}

function annualProfile() {
  const model = env.ANTHROPIC_NARRATIVE_MODEL;
  env.ANTHROPIC_NARRATIVE_MODEL = "claude-haiku-5-5";
  onTestFinished(() => {
    env.ANTHROPIC_NARRATIVE_MODEL = model;
  });
  store.rows.splice(0);
}

function seedAnnualIntro(hash: string, sentences: string[] | null) {
  store.intros.set(profileId, { hash, sentences, owner: "alice", reportIds: ["r1", "r2", "r3"] });
}

const mainMixedUnitImprovementHash =
  "a8ebed751a130494df1146ef7e23ecf299109597a4cdae891057edce6ab1258e";

test.each([
  {
    markerKey: "hemoglobin",
    name: "Hemoglobin",
    unit: "gm%",
    uncheckedUnit: "gm%",
    values: [8, 14, 12],
    mainHash: "e45a00ceefe3bc01492e6df96b0f88880c263a9e093aa0b9ee1c67be305b63ef",
  },
  {
    markerKey: "hemoglobin",
    name: "Hemoglobin",
    unit: "g/dL",
    uncheckedUnit: "gm%",
    values: [8, 14, 12],
    mainHash: mainMixedUnitImprovementHash,
  },
  {
    markerKey: "esr",
    name: "Erythrocyte sedimentation rate",
    unit: "mm/hr",
    uncheckedUnit: "mm/h",
    values: [60, 8, 22],
    mainHash: "f98e09a61d390ddb8ece4a092d96414ad6d8987f60339e2e9c036dd31bd41808",
  },
] as const)(
  "Year Review withholds improvement for $markerKey in $unit across an unchecked reading",
  async ({ markerKey, name, unit, uncheckedUnit, values, mainHash }) => {
    annualProfile();
    const [earlier, unchecked, latest] = values;
    store.rows.push(
      annualReading("r1", earlier, "risk", unit, markerKey),
      annualReading("r2", unchecked, null, uncheckedUnit, markerKey),
      annualReading("r3", latest, "watch", unit, markerKey),
    );
    const hash = await currentYearReviewIntroHash("alice", profileId);
    expect.soft(hash).toBeNull();
    const stale = ["One marker improved."];
    seedAnnualIntro(hash ?? mainHash, stale);
    const result = await getReview();
    expect.soft(result.body.moved).toMatchObject([
      {
        markerKey,
        from: { value: earlier, status: "risk" },
        to: { value: latest, status: "watch" },
      },
    ]);
    expect.soft(result.body.moved[0] ?? {}).not.toHaveProperty("direction");
    expect(result.body).not.toHaveProperty("currentRiskOnly");
    expect
      .soft(result.body.intro)
      .toEqual([
        "This review covers 3 reports from 2 labs.",
        "Your score went from 80 to 86.",
        `We cannot confirm the change in ${name} because we could not check a reading between these results.`,
      ]);
    expect.soft(await writeIntro()).toEqual(result);
    expect.soft(store.create).not.toHaveBeenCalled();
    expect(store.drafts).toEqual([]);

    const exported = await app.request("/me/export");
    expect(exported.status).toBe(200);
    expect(await exported.json()).toMatchObject({
      profiles: [{ id: profileId, yearReviewIntro: null }],
    });
    expect(store.intros.get(profileId)?.sentences).toEqual(stale);
  },
);

test("Year Review keeps current risk visible without claiming it continued from an unchecked reading", async () => {
  annualProfile();
  store.rows.push(annualReading("r1", 14, null, "gm%"), annualReading("r3", 8, "risk", "gm%"));
  const mainHash = "b06557fe64c16515294168a18cc73030aa3bdff72a3a136641f9aea8582555b6";
  const hash = await currentYearReviewIntroHash("alice", profileId);
  expect.soft(hash).toBeNull();
  seedAnnualIntro(hash ?? mainHash, ["Hemoglobin kept risk status."]);
  const result = await getReview();
  expect(result.body.stillAtRisk).toMatchObject([
    {
      markerKey: "hemoglobin",
      from: { value: 14, status: "unknown" },
      to: { value: 8, status: "risk" },
    },
  ]);
  expect
    .soft(result.body.intro)
    .toEqual([
      "This review covers 3 reports from 2 labs.",
      "Your score went from 80 to 86.",
      "Hemoglobin has risk status in the latest reading.",
    ]);
  expect.soft(await writeIntro()).toEqual(result);
  store.intros.delete(profileId);
  expect.soft(await writeIntro()).toEqual(result);
  expect(store.create).not.toHaveBeenCalled();
  expect(store.drafts).toEqual([]);
});

test("Year Review keeps a withheld pair beside the same marker's same-day conflict", async () => {
  annualProfile();
  const latest = store.reports[3]!;
  store.reports.splice(3, 0, { ...latest, id: "r4" });
  store.rows.push(
    annualReading("r1", 8, "risk", "gm%"),
    annualReading("r2", 14, null, "gm%"),
    annualReading("r4", 7, "risk", "gm%"),
    annualReading("r3", 12, "watch", "gm%"),
  );
  const result = await getReview();
  expect(result.status).toBe(200);
  expect.soft(result.body.moved).toMatchObject([
    {
      markerKey: "hemoglobin",
      from: { value: 8, status: "risk" },
      to: { value: 12, status: "watch" },
    },
  ]);
  expect(result.body.moved[0] ?? {}).not.toHaveProperty("direction");
  expect(result.body.conflicts).toMatchObject([
    {
      markerKey: "hemoglobin",
      days: [
        {
          date: latest.collectedAt,
          readings: expect.arrayContaining([
            { reportId: "r4", value: 7, status: "risk", unit: "gm%", labName: null },
            { reportId: "r3", value: 12, status: "watch", unit: "gm%", labName: null },
          ]),
        },
      ],
    },
  ]);
  expect(result.body.intro).toBeNull();
  expect(await writeIntro()).toEqual(result);
  expect(store.create).not.toHaveBeenCalled();
});

test("Year Review makes no model call if an unchecked reading arrives while the intro waits", async () => {
  annualProfile();
  store.rows.push(annualReading("r1", 8, "risk", "g/dL"), annualReading("r3", 12, "watch", "g/dL"));
  const [, result] = await Promise.all([
    runPaidCall("alice", async () => {
      await setImmediate();
      store.rows.push(annualReading("r2", 14, null, "gm%"));
    }),
    writeIntro(),
  ]);

  expect(result).toEqual(await getReview());
  expect(result.body.intro).toContain(
    "We cannot confirm the change in Hemoglobin because we could not check a reading between these results.",
  );
  expect(store.create).not.toHaveBeenCalled();
});

test.each(["an unchecked reading", "a same-day conflict"])(
  "Year Review skips the paid intro when %s arrives during the budget lookup",
  async (arrival) => {
    annualProfile();
    const [middle] = store.reports.splice(2, 1);
    const latest = store.reports.at(-1)!;
    store.rows.push(
      annualReading("r1", 8, "risk", "g/dL"),
      annualReading("r3", 12, "watch", "g/dL"),
    );
    store.create.mockResolvedValueOnce(
      intro([{ text: "Hemoglobin moved from risk to watch status.", citedKeys: ["hemoglobin"] }]),
    );
    const save = vi.spyOn(store.repo, "saveIntro");
    onTestFinished(() => {
      save.mockRestore();
    });
    let signalStarted!: () => void;
    let resume!: (count: number) => void;
    const started = new Promise<void>((resolve) => {
      signalStarted = resolve;
    });
    const budget = new Promise<number>((resolve) => {
      resume = resolve;
    });
    store.countDraftsLastDay.mockImplementationOnce(() => {
      signalStarted();
      return budget;
    });

    const pending = writeIntro();
    await started;
    if (arrival === "an unchecked reading") {
      store.reports.push(middle!);
      store.rows.push(annualReading(middle!.id, 14, null, "gm%"));
    } else {
      store.reports.splice(2, 0, { ...latest, id: "r4" });
      store.rows.push(annualReading("r4", 7, "risk", "g/dL"));
    }
    resume(0);

    const result = await pending;
    expect(result).toEqual(await getReview());
    if (arrival === "an unchecked reading") {
      expect(result.body.intro).toContain(
        "We cannot confirm the change in Hemoglobin because we could not check a reading between these results.",
      );
    } else {
      expect(result.body).toMatchObject({ intro: null, conflicts: [{ markerKey: "hemoglobin" }] });
    }
    expect.soft(store.create).not.toHaveBeenCalled();
    expect.soft(save).not.toHaveBeenCalled();
    expect.soft(store.jobs).toEqual([]);
    expect(store.drafts).toEqual([]);
  },
);

test.each([
  [
    "improvement with a gap before the review window",
    "r0",
    "risk",
    "watch",
    "improved",
    mainMixedUnitImprovementHash,
  ],
  [
    "improvement with a gap before the first compared reading",
    "r1",
    "risk",
    "watch",
    "improved",
    mainMixedUnitImprovementHash,
  ],
  [
    "improvement with a checked middle reading",
    null,
    "risk",
    "watch",
    "improved",
    mainMixedUnitImprovementHash,
  ],
  [
    "worsening across a gap",
    "r2",
    "watch",
    "risk",
    "worsened",
    "a5f7d413c556c8cda35db620c709e2f1e840660c40376a570cef8d6f8af1f9f5",
  ],
  [
    "continued risk across a gap",
    "r2",
    "risk",
    "risk",
    "same",
    "47454e15329eafd378d4a51e550f85e0ae2a1d4567a44c3d72885897d5f5427d",
  ],
] as const)(
  "Year Review preserves %s and reuses the main intro",
  async (_scenario, gap, start, end, direction, mainHash) => {
    annualProfile();
    const startReport = gap === "r1" ? "r2" : "r1";
    const a = start === "risk" ? 8 : 12;
    const b = end === "risk" ? 8 : 12;
    store.rows.push(
      annualReading(startReport, a, start, "g/dL"),
      annualReading("r3", b, end, "g/dL"),
      gap ? annualReading(gap, 14, null, "gm%") : annualReading("r2", 10, "watch", "g/dL"),
    );
    const hash = (await currentYearReviewIntroHash("alice", profileId))!;
    expect.soft(hash).toBe(mainHash);
    seedAnnualIntro(hash, null);
    const { body } = await getReview();
    if (direction === "same") {
      expect(body.moved).toEqual([]);
      expect(body.stillAtRisk).toMatchObject([
        { markerKey: "hemoglobin", from: { status: "risk" }, to: { status: "risk" } },
      ]);
      expect(body.intro).toContain("1 marker kept risk status.");
    } else {
      expect(body.moved).toMatchObject([
        { markerKey: "hemoglobin", direction, from: { value: a }, to: { value: b } },
      ]);
      expect(body.stillAtRisk).toEqual([]);
      expect(body.intro).toContain(
        direction === "improved" ? "1 marker moved to a better status." : "1 marker got worse.",
      );
    }
    const sentences = ["The existing intro is current."];
    seedAnnualIntro(mainHash, sentences);
    expect.soft((await getReview()).body.intro).toEqual(sentences);
    expect.soft((await writeIntro()).body.intro).toEqual(sentences);
    expect(store.create).not.toHaveBeenCalled();
    expect(store.drafts).toEqual([]);
  },
);

test("a queued intro excludes a deleted report from the prompt, review and cache key", async () => {
  store.reports.push({ id: "r4", collectedAt: "2025-04-01", score: 91, labName: "Moon Labs" });
  marker("r4", "creatinine", 1.1, "optimal", "mg/dL");

  const [, { status, body }] = await Promise.all([
    runPaidCall("alice", async () => {
      await setImmediate();
      store.reports.pop();
    }),
    writeIntro(),
  ]);

  expect(status).toBe(200);
  const request = store.create.mock.calls[0]![0];
  expect(request.messages[0].content[0].text).toContain("2024-03-09 to 2025-03-29. Reports: 3");
  expect(JSON.stringify(request)).not.toContain("creatinine");
  expect(body).toMatchObject({ to: "2025-03-29", reportCount: 3, score: { to: 86 } });
  expect(body.measuredOnce.map(({ markerKey }) => markerKey)).toEqual(["vitamin_b12", "ferritin"]);
  expect(body.intro).toEqual(goodIntro.map(({ text }) => text));
  expect(await writeIntro()).toEqual({ status, body });
  expect(store.create).toHaveBeenCalledTimes(1);
});

test("a queued intro returns 404 without calling Claude if only one visit remains", async () => {
  const [, { status }] = await Promise.all([
    runPaidCall("alice", async () => {
      await setImmediate();
      store.reports.splice(1, 2);
    }),
    writeIntro(),
  ]);

  expect(status).toBe(404);
  expect(store.create).not.toHaveBeenCalled();
});

test("parallel requests for one profile get the same intro with one Claude call", async () => {
  const responses = await Promise.all([writeIntro(), writeIntro()]);

  expect(store.create).toHaveBeenCalledTimes(1);
  for (const { status, body } of responses) {
    expect(status).toBe(200);
    expect(body.intro).toEqual(goodIntro.map(({ text }) => text));
  }
});

test("parallel intro requests for one account call Claude once near the monthly cap", async () => {
  store.profiles.add("5f0c6a8e-6c1a-4a39-9c43-2c1f7c3e2a11");
  store.profiles.add("5f0c6a8e-6c1a-4a39-9c43-2c1f7c3e2a12");
  store.jobs.push({ outputTokens: env.CLAUDE_MONTHLY_CAP_CENTS * 1000 - 1 });

  const responses = await Promise.all([...store.profiles].map((id) => writeIntro("alice", id)));

  expect(store.create).toHaveBeenCalledTimes(1);
  expect(responses.map(({ status }) => status)).toEqual([200, 200, 200]);
  expect(responses.filter(({ body }) => body.intro?.[0] === engineText[0])).toHaveLength(2);
});

test("over the monthly Claude cap the intro is the engine text, with no Claude call and nothing cached", async () => {
  store.jobs.push({ outputTokens: env.CLAUDE_MONTHLY_CAP_CENTS * 1000 });
  const { status, body } = await writeIntro();
  expect(status).toBe(200);
  expect(body.intro).toEqual(engineText);
  expect(store.create).not.toHaveBeenCalled();
  expect(await getReview()).toMatchObject({ status: 200, body: { intro: null } });
  expect(store.create).not.toHaveBeenCalled();

  store.jobs.pop();
  const paid = goodIntro.map(({ text }) => text);
  expect(await writeIntro()).toMatchObject({ status: 200, body: { intro: paid } });
  expect(await getReview()).toMatchObject({ status: 200, body: { intro: paid } });
  expect(store.create).toHaveBeenCalledTimes(1);
});

test.each([
  { first: 160, firstStatus: "risk", last: 90, lastStatus: "optimal", direction: "improved" },
  { first: 90, firstStatus: "optimal", last: 160, lastStatus: "risk", direction: "worsened" },
])(
  "a same-day upload of $first before $last adds evidence to the old response",
  async ({ first, firstStatus, last, lastStatus, direction }) => {
    const unit = "mg/dL";
    const glucose = "glucose_fasting";
    const key = "ldl_cholesterol";
    const lastReport = store.reports[3]!;
    const earlier = { ...lastReport, id: "r4" };
    store.reports.splice(3, 0, earlier);
    store.rows.length = 0;
    marker("r1", glucose, 105, "watch", unit);
    marker(lastReport.id, glucose, last, lastStatus, unit);
    marker(lastReport.id, key, 190, "risk", unit);
    const base = await getReview();
    const hash = await currentYearReviewIntroHash("alice", profileId);
    expect(base.status).toBe(200);
    expect(base.body).toMatchObject({
      intro: null,
      moved: [{ markerKey: glucose, direction }],
      measuredOnce: [{ markerKey: key, status: "risk" }],
    });
    expect(base.body).not.toHaveProperty("conflicts");

    marker(earlier.id, glucose, first, firstStatus, unit);
    const { status, body } = await getReview();
    expect(status).toBe(200);
    const { conflicts, ...legacy } = body;
    expect(legacy).toEqual(base.body);
    expect(conflicts).toMatchObject([
      {
        markerKey: glucose,
        days: [
          {
            date: lastReport.collectedAt,
            readings: expect.arrayContaining([
              { reportId: earlier.id, value: first, status: firstStatus, unit, labName: null },
              { reportId: lastReport.id, value: last, status: lastStatus, unit, labName: null },
            ]),
          },
        ],
      },
    ]);
    expect(await writeIntro()).toEqual({ status, body });
    expect(store.intros.has(profileId)).toBe(false);

    const sentences = ["LDL cholesterol has risk status."];
    expect(await currentYearReviewIntroHash("alice", profileId)).toBe(hash);
    expect(hash).toEqual(expect.any(String));
    store.intros.set(profileId, { hash: hash!, sentences, owner: "alice", reportIds: [] });
    expect(await getReview()).toEqual({ status, body });
    expect(await writeIntro()).toEqual({ status, body });
    expect(store.intros.get(profileId)?.sentences).toEqual(sentences);
    expect(store.create).not.toHaveBeenCalled();
  },
);

const ecgDate = "2025-01-10";
const performed = "2025-01-11";
const anotherDay = "2025-01-12";

function ecg(reportId: string, value: number, performedAt: string | null, unit = "bpm") {
  return {
    reportId,
    markerKey: "heart_rate",
    value,
    unit,
    status: value >= 150 ? ("risk" as const) : ("optimal" as const),
    source: "study" as const,
    performedAt,
  };
}

function seedEcgReview(...rows: (typeof store.rows)[number][]) {
  store.reports[3]!.collectedAt = ecgDate;
  store.rows.splice(0, store.rows.length, ...rows);
}

test.each([
  [
    "the recent improvement",
    [ecg("r1", 150, null), ecg("r3", 72, performed), ecg("r3", 150, performed)],
    "improved",
    [[ecgDate, [72, 150]]],
  ],
  [
    "kept risk in reverse storage order",
    [ecg("r1", 150, null), ecg("r3", 150, performed), ecg("r3", 72, performed)],
    "kept risk",
    [[ecgDate, [72, 150]]],
  ],
  [
    "the earlier improvement endpoint",
    [ecg("r2", 150, "2024-09-02"), ecg("r2", 72, "2024-09-02"), ecg("r3", 72, null)],
    "improved",
    [["2024-09-01", [72, 150]]],
  ],
  [
    "worsening",
    [ecg("r1", 72, null), ecg("r3", 150, performed), ecg("r3", 72, performed)],
    "worsened",
    [[ecgDate, [72, 150]]],
  ],
  [
    "an existing report-day warning",
    [ecg("r1", 150, null), ecg("r3", 72, ecgDate), ecg("r3", 150, ecgDate)],
    "improved",
    [[ecgDate, [72, 150]]],
  ],
  [
    "separate performed days",
    [ecg("r3", 72, performed), ecg("r3", 150, anotherDay)],
    undefined,
    [],
  ],
  [
    "separate reports sharing a performed day",
    [ecg("r2", 150, performed), ecg("r3", 72, performed)],
    "improved",
    [],
  ],
  [
    "report-day and performed-day disagreements together",
    [
      ecg("r3", 65, ecgDate),
      ecg("r3", 155, ecgDate),
      ecg("r3", 72, performed),
      ecg("r3", 150, performed),
    ],
    undefined,
    [[ecgDate, [65, 72, 150, 155]]],
  ],
  [
    "two disputed performed days",
    [
      ecg("r3", 72, performed),
      ecg("r3", 150, performed),
      ecg("r3", 72, anotherDay),
      ecg("r3", 155, anotherDay),
    ],
    undefined,
    [[ecgDate, [72, 72, 150, 155]]],
  ],
  [
    "incompatible units",
    [ecg("r3", 72, performed), ecg("r3", 150, performed, "ms")],
    undefined,
    [],
  ],
  [
    "a report outside the window with an in-window performed day",
    [ecg("r0", 72, performed), ecg("r0", 150, performed), ecg("r3", 72, null)],
    undefined,
    [],
  ],
  [
    "missing performed dates",
    [ecg("r3", 72, null), ecg("r3", 150, null)],
    undefined,
    [[ecgDate, [72, 150]]],
  ],
] as const)(
  "Year Review lists the expected ECG evidence for %s",
  async (_, rows, direction, days) => {
    seedEcgReview(...rows);

    const { status, body } = await getReview();
    expect(status).toBe(200);
    if (direction === "kept risk") {
      expect(body.stillAtRisk).toMatchObject([
        { markerKey: "heart_rate", from: { value: 150 }, to: { value: 150 } },
      ]);
      expect(body.moved).toEqual([]);
    } else if (direction) {
      expect(body.moved).toMatchObject([{ markerKey: "heart_rate", direction }]);
    }
    const evidence = body.conflicts?.map(({ markerKey, days }) => ({
      markerKey,
      days: days.map(({ date, readings }) => ({
        date,
        values: readings.map(({ value }) => value).sort((a, b) => a - b),
      })),
    }));
    expect(evidence).toEqual(
      days.length
        ? [{ markerKey: "heart_rate", days: days.map(([date, values]) => ({ date, values })) }]
        : undefined,
    );
  },
);

test("Year Review keeps the intro hash for a clean performed day and hides a disputed intro", async () => {
  seedEcgReview(ecg("r1", 150, null), ecg("r3", 72, performed));
  const hash = await currentYearReviewIntroHash("alice", profileId);
  expect(hash).toEqual(expect.any(String));
  const sentences = ["Heart rate on the ECG moved to optimal status."];
  store.intros.set(profileId, { hash: hash!, sentences, owner: "alice", reportIds: [] });
  const before = await getReview();
  expect(before.body.intro).toEqual(sentences);

  store.rows.push(ecg("r3", 150, anotherDay));
  expect(await currentYearReviewIntroHash("alice", profileId)).toBe(hash);
  expect(await getReview()).toEqual(before);

  store.rows.push(ecg("r3", 150, performed));
  const disputed = await getReview();
  expect(disputed.body).toMatchObject({ intro: null, conflicts: [{ markerKey: "heart_rate" }] });
  expect(await writeIntro()).toEqual(disputed);
  expect(await currentYearReviewIntroHash("alice", profileId)).toBe(hash);
  expect(store.intros.get(profileId)?.sentences).toEqual(sentences);
  expect(store.create).not.toHaveBeenCalled();
});

test("Year Review keeps visible text evidence when it adds a performed-day conflict", async () => {
  const optimal = ecg("r3", 72, performed);
  const text = { reportId: "r3", markerKey: optimal.markerKey, value: null, unit: null };
  seedEcgReview(
    ecg("r1", 150, null),
    optimal,
    { ...text, valueText: "Normal", status: "optimal" },
    { ...text, valueText: "Fast", status: "risk" },
  );
  const textReadings = [
    { reportId: "r3", valueText: "Normal", status: "optimal", labName: null },
    { reportId: "r3", valueText: "Fast", status: "risk", labName: null },
  ];
  expect((await getReview()).body.conflicts).toMatchObject([
    { markerKey: "heart_rate", days: [{ date: ecgDate, readings: [], textReadings }] },
  ]);

  store.rows.push(ecg("r3", 150, performed));
  expect((await getReview()).body.conflicts).toMatchObject([
    {
      markerKey: "heart_rate",
      days: [{ date: ecgDate, readings: [{ value: 72 }, { value: 150 }], textReadings }],
    },
  ]);
});

test("Year Review appends mixed evidence after existing numeric study readings", async () => {
  const markerKey = "heart_rate";
  seedEcgReview(
    ecg("r1", 65, null),
    ecg("r1", 155, null),
    ecg("r3", 75, ecgDate),
    ecg("r3", 72, performed),
    ecg("r3", 150, performed),
  );
  const baseline = await getReview();
  const [first, study] = baseline.body.conflicts?.[0]?.days ?? [];
  expect(first?.readings.map(({ value }) => value)).toEqual([65, 155]);
  expect(study?.readings.map(({ value }) => value)).toEqual([72, 150]);

  store.rows.push({
    ...ecg("r3", 75, ecgDate),
    value: null,
    unit: null,
    valueText: "Fast",
    status: "risk",
  });
  expect(await getReview()).toEqual({
    ...baseline,
    body: {
      ...baseline.body,
      conflicts: [
        {
          ...baseline.body.conflicts?.[0],
          days: [
            first,
            {
              ...study,
              readings: [
                ...study!.readings,
                { reportId: "r3", value: 75, unit: "bpm", status: "optimal", labName: null },
              ],
              textReadings: [{ reportId: "r3", valueText: "Fast", status: "risk", labName: null }],
            },
          ],
        },
      ],
    },
  });
});

test("a conflicting write keeps the cached intro when an older paid intro is pending", async () => {
  const user = "conflict-cached-intro";
  store.account.owner = user;
  const lastReport = store.reports[3]!;
  const score = lastReport.score;
  const sentences = [goodIntro[1]!.text];
  store.create.mockResolvedValue(intro([goodIntro[1]!]));
  store.failedSaves = 1;
  expect(await writeIntro(user)).toMatchObject({ status: 200, body: { intro: sentences } });
  expect(store.intros.has(profileId)).toBe(false);

  lastReport.score = score + 1;
  expect(await writeIntro(user)).toMatchObject({ status: 200, body: { intro: sentences } });
  const cached = store.intros.get(profileId);
  expect(cached?.hash).toBe(await currentYearReviewIntroHash(user, profileId));
  marker("r1", "ldl_cholesterol", 90, "optimal", "mg/dL");
  expect(await currentYearReviewIntroHash(user, profileId)).toBe(cached?.hash);
  store.create.mockClear();

  const [, result] = await Promise.all([
    runPaidCall(user, async () => {
      await setImmediate();
      store.rows.pop();
      lastReport.score = score;
    }),
    writeIntro(user),
  ]);

  expect(result).toMatchObject({
    status: 200,
    body: { conflicts: [{ markerKey: "ldl_cholesterol" }], intro: null },
  });
  expect(store.intros.get(profileId)).toEqual(cached);
  expect(store.create).not.toHaveBeenCalled();
});

test("a failed reload after a rejected draft stops the retry and leaves the intro open", async ({
  onTestFinished,
}) => {
  const reload = vi.spyOn(store.trendsRepo, "listDoneReports");
  onTestFinished(() => {
    reload.mockRestore();
  });
  store.create.mockImplementationOnce(async () => {
    reload.mockRejectedValueOnce(new Error("Read failed"));
    return intro([{ text: "Bad; sentence.", citedKeys: [] }]);
  });

  expect(await writeIntro()).toMatchObject({ status: 200, body: { intro: engineText } });
  expect(store.create).toHaveBeenCalledOnce();
  expect(store.intros.has(profileId)).toBe(false);

  const sentences = goodIntro.map(({ text }) => text);
  expect(await writeIntro()).toMatchObject({ status: 200, body: { intro: sentences } });
  expect(store.create).toHaveBeenCalledTimes(2);
  expect(store.intros.get(profileId)?.sentences).toEqual(sentences);
});

test("a conflicting review saves a pending intro before it expires", async ({ onTestFinished }) => {
  vi.useFakeTimers();
  onTestFinished(() => {
    vi.useRealTimers();
  });
  const user = "conflict-pending-intro";
  store.account.owner = user;
  store.reports.splice(0, store.reports.length, store.reports[1]!, store.reports[3]!);
  const reports = store.reports.map(({ id }) => id);
  const hash = await currentYearReviewIntroHash(user, profileId);
  expect(hash).toEqual(expect.any(String));
  const sentences = [goodIntro[1]!.text];
  store.create.mockResolvedValue(intro([goodIntro[1]!]));
  store.failedSaves = 1;

  expect(await writeIntro(user)).toMatchObject({ status: 200, body: { intro: sentences } });
  expect(store.intros.has(profileId)).toBe(false);

  marker("r1", "ldl_cholesterol", 90, "optimal", "mg/dL");
  expect(await currentYearReviewIntroHash(user, profileId)).toBe(hash);
  expect(await writeIntro(user)).toMatchObject({
    status: 200,
    body: { conflicts: [{ markerKey: "ldl_cholesterol" }], intro: null },
  });
  expect(store.intros.get(profileId)).toMatchObject({ hash, sentences, reportIds: reports });
  expect(store.create).toHaveBeenCalledOnce();

  vi.advanceTimersByTime(3_600_000);
  store.rows.pop();
  expect(await writeIntro(user)).toMatchObject({ status: 200, body: { intro: sentences } });
  expect(store.create).toHaveBeenCalledOnce();
});

test.each([0, 1])(
  "a rejected draft interrupted by a transient ECG conflict is cached with %i save failures",
  async (failedSaves) => {
    vi.useFakeTimers();
    onTestFinished(() => {
      vi.useRealTimers();
    });
    const user = `transient-conflict-${failedSaves}`;
    store.account.owner = user;
    store.rows.length = 0;
    marker("r1", "heart_rate", 72, "optimal", "bpm");
    marker("r3", "heart_rate", 105, "watch", "bpm");
    const base = await getReview(user);
    const hash = await currentYearReviewIntroHash(user, profileId);
    expect(base.status).toBe(200);
    expect(hash).toEqual(expect.any(String));
    const rejected = intro([{ text: "Bad; sentence.", citedKeys: [] }]);
    store.failedSaves = failedSaves;
    store.create.mockResolvedValue(rejected).mockImplementationOnce(async () => {
      marker("r1", "heart_rate", 150, "risk", "bpm");
      return rejected;
    });

    expect(await writeIntro(user)).toMatchObject({
      status: 200,
      body: { conflicts: [{ markerKey: "heart_rate" }], intro: null },
    });
    expect(store.create).toHaveBeenCalledOnce();
    expect(await currentYearReviewIntroHash(user, profileId)).toBe(hash);
    if (failedSaves) expect(store.intros.has(profileId)).toBe(false);
    expect(await writeIntro(user)).toMatchObject({
      status: 200,
      body: { conflicts: [{ markerKey: "heart_rate" }], intro: null },
    });
    expect(store.intros.get(profileId)).toMatchObject({ hash, sentences: null });
    expect(store.create).toHaveBeenCalledOnce();

    vi.advanceTimersByTime(3_600_000);
    store.rows.pop();
    const { body: restored } = await getReview(user);
    expect({ ...restored, intro: null }).toEqual(base.body);
    expect(await currentYearReviewIntroHash(user, profileId)).toBe(hash);
    const retry = await writeIntro(user);
    expect(retry).toMatchObject({ status: 200, body: { intro: expect.any(Array) } });
    expect(store.intros.get(profileId)).toMatchObject({ hash, sentences: null });
    expect(store.create).toHaveBeenCalledOnce();
  },
);

test.each([false, true])(
  "case D hides the stored intro during a text conflict, pending %s",
  async (pending) => {
    const user = `text-conflict-intro-${pending}`;
    store.account.owner = user;
    const markerKey = "hbsag";
    const marker = { markerKey, unit: null };
    store.rows.push({ ...marker, reportId: "r1", value: 2, status: null });
    const hash = await currentYearReviewIntroHash(user, profileId);
    expect(hash).toEqual(expect.any(String));
    if (pending) store.failedSaves = 1;
    const baseline = await writeIntro(user);
    const reportIds = ["r1", "r2", "r3"];
    const cached = { hash, sentences: baseline.body.intro, owner: user, reportIds };
    expect(baseline.status).toBe(200);
    expect(baseline.body.intro).toEqual(goodIntro.map(({ text }) => text));
    expect(store.intros.get(profileId)).toEqual(pending ? undefined : cached);

    store.rows.push(
      { ...marker, reportId: "r3", value: null, valueText: "Negative", status: "optimal" },
      { ...marker, reportId: "r3", value: null, valueText: "Positive", status: "risk" },
    );
    const { status, body } = await getReview(user);
    expect(status).toBe(200);
    const { conflicts, ...legacy } = body;
    expect(legacy).toEqual({ ...baseline.body, intro: null });
    expect(legacy.measuredOnce).toContainEqual(
      expect.objectContaining({ markerKey, value: 2, status: "unknown", date: "2024-03-09" }),
    );
    expect(conflicts).toMatchObject([
      {
        markerKey,
        days: [
          {
            date: "2025-03-29",
            readings: [],
            textReadings: [
              { reportId: "r3", valueText: "Negative", status: "optimal", labName: null },
              { reportId: "r3", valueText: "Positive", status: "risk", labName: null },
            ],
          },
        ],
      },
    ]);
    expect(await currentYearReviewIntroHash(user, profileId)).toBe(hash);
    expect(await writeIntro(user)).toEqual({ status, body });
    expect(store.intros.get(profileId)).toEqual(cached);

    store.rows.pop();
    expect(await getReview(user)).toEqual(baseline);
    expect(await writeIntro(user)).toEqual(baseline);
    expect(store.create).toHaveBeenCalledOnce();
  },
);

function textResult(
  reportId: string,
  valueText: string,
  status: "optimal" | "risk",
  labName = "Lab A",
) {
  return { reportId, valueText, status, labName };
}

function hbsagText(...results: ReturnType<typeof textResult>[]) {
  store.rows.push(
    ...results.map((result) => ({ ...result, markerKey: "hbsag", value: null, unit: null })),
  );
}

test.each([
  { method: "GET", requestReview: getReview },
  { method: "POST", requestReview: writeIntro },
])(
  "$method shows the only conflict even when its marker is absent from the other review lists",
  async ({ requestReview }) => {
    const date = "2025-03-29";
    store.reports.push({ id: "r4", collectedAt: date, score: 86, labName: "Lab B" });
    const textReadings = [
      textResult("r3", "Negative", "optimal"),
      textResult("r4", "Positive", "risk", "Lab B"),
    ];
    hbsagText(...textReadings);

    const path = `/trends/hbsag?profileId=${profileId}`;
    expect((await app.request(path)).status).toBe(404);
    const detail = await app.request(`${path}&textConflicts=1`);
    expect(detail.status).toBe(200);
    expect(await detail.json()).toMatchObject({
      points: [],
      textConflicts: [{ date, readings: [], textReadings }],
    });

    const { status, body } = await requestReview();
    expect(status).toBe(200);
    expect(store.create).not.toHaveBeenCalled();
    expect(store.intros.has(profileId)).toBe(false);
    expect([...body.moved, ...body.stillAtRisk, ...body.measuredOnce]).not.toContainEqual(
      expect.objectContaining({ markerKey: "hbsag" }),
    );
    expect(body).toMatchObject({
      intro: null,
      conflicts: [
        {
          markerKey: "hbsag",
          name: expect.any(String),
          days: [{ date, readings: [], textReadings }],
        },
      ],
    });
  },
);

test("Year Review lists a mixed conflict even when the text is the selected result", async () => {
  const text = textResult("r3", "Positive", "risk");
  hbsagText(text);
  marker("r3", "hbsag", 2, "optimal", "");

  expect(await getReview()).toMatchObject({
    status: 200,
    body: {
      conflicts: [
        {
          markerKey: "hbsag",
          days: [
            {
              date: "2025-03-29",
              readings: [{ reportId: "r3", value: 2, unit: "", status: "optimal", labName: null }],
              textReadings: [text],
            },
          ],
        },
      ],
    },
  });
});

test("Year Review adds a text conflict day between unchanged numeric conflict days", async () => {
  for (const reportId of ["r1", "r3"]) {
    marker(reportId, "hbsag", 10, "risk", "");
    marker(reportId, "hbsag", 2, "optimal", "");
  }
  const baseline = await getReview();
  const days = baseline.body.conflicts?.[0]?.days;
  expect(days?.map(({ date }) => date)).toEqual(["2024-03-09", "2025-03-29"]);

  const textReadings = [
    textResult("r2", "Negative", "optimal"),
    textResult("r2", "Positive", "risk"),
  ];
  hbsagText(...textReadings);
  expect(await getReview()).toEqual({
    ...baseline,
    body: {
      ...baseline.body,
      conflicts: [
        {
          ...baseline.body.conflicts?.[0],
          days: [days?.[0], { date: "2024-09-01", readings: [], textReadings }, days?.[1]],
        },
      ],
    },
  });
});

test("equal text in two reports and earlier disagreements preserve the review and intro hash", async () => {
  store.reports.push({ id: "r4", collectedAt: "2025-03-29", score: 86, labName: "Lab B" });
  const baseline = await writeIntro();
  const hash = await currentYearReviewIntroHash("alice", profileId);
  expect(hash).toMatch(/^[a-f0-9]{64}$/);
  expect(baseline.body.intro).toEqual(goodIntro.map(({ text }) => text));
  expect(baseline.body).not.toHaveProperty("conflicts");
  hbsagText(
    textResult("r3", "Negative", "optimal"),
    textResult("r4", "Negative", "optimal", "Lab B"),
  );
  expect(await getReview()).toEqual(baseline);
  hbsagText(textResult("r0", "Negative", "optimal"), textResult("r0", "Positive", "risk"));
  expect(await currentYearReviewIntroHash("alice", profileId)).toBe(hash);
  expect(await getReview()).toEqual(baseline);
  expect(await writeIntro()).toEqual(baseline);
  expect(store.create).toHaveBeenCalledOnce();
});

test("POST explains the conflict when it disappears before the intro can run", async ({
  onTestFinished,
}) => {
  const mock = vi.spyOn(store.trendsRepo, "listMarkerRows");
  onTestFinished(() => mock.mockRestore());
  hbsagText(textResult("r3", "Negative", "optimal"), textResult("r3", "Positive", "risk"));
  const initialRows = await store.trendsRepo.listMarkerRows("alice", profileId);
  store.rows.splice(-2);
  mock.mockResolvedValueOnce(initialRows);

  const { status, body } = await writeIntro();
  expect(status).toBe(200);
  expect(body).not.toHaveProperty("conflicts");
  expect(store.create).not.toHaveBeenCalled();
  expect(store.intros.has(profileId)).toBe(false);
  expect(body.intro).toEqual(["We paused the intro because readings disagreed."]);
});

test("Year Review keeps the numeric Vitamin D warning and adds same-day text evidence", async () => {
  store.rows.splice(0);
  const markerKey = "vitamin_d";
  const reportId = "r3";
  const unit = "ng/mL";
  store.rows.push({
    reportId,
    markerKey,
    value: null,
    valueText: "Normal",
    unit: null,
    status: "optimal",
  });
  marker(reportId, markerKey, 10, "risk", unit);
  marker(reportId, markerKey, 45, "optimal", unit);

  const { status, body } = await getReview();
  expect(status).toBe(200);
  expect(body.conflicts).toEqual([
    {
      markerKey,
      name: "Vitamin D (25-OH)",
      days: [
        {
          date: "2025-03-29",
          readings: [
            { reportId, value: 10, status: "risk", unit, labName: null },
            { reportId, value: 45, status: "optimal", unit, labName: null },
          ],
          textReadings: [{ reportId, valueText: "Normal", status: "optimal", labName: null }],
        },
      ],
    },
  ]);
  expect((await app.request(`/trends/${markerKey}?profileId=${profileId}`)).status).toBe(404);
});
