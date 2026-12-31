import Anthropic from "@anthropic-ai/sdk";
import { format } from "node:util";
import { Hono } from "hono";
import { beforeEach, describe, expect, onTestFinished, test, vi } from "vitest";
import { env } from "../../config/env.js";
import { handleError } from "../../common/problem.js";
import type { AuthEnv } from "../../middleware/auth.js";
import { addUnrecordedCall, stepUsage } from "../extraction/index.js";
import { reportsRoutes } from "../reports/index.js";
import { atClaudeFailureLimit, recordClaudeFailure, userCostCentsLastDay } from "../spend/index.js";
import { yearReviewRoutes } from "../year-review/index.js";
import { episodesRoutes, profileEpisodesRoutes, reportEpisodeRoutes } from "./episodes.routes.js";
import { currentEpisodeSummary } from "./episodes.service.js";

const ids = vi.hoisted(() => ({
  profile: "5f0c6a8e-6c1a-4a39-9c43-2c1f7c3e2a10",
  otherProfile: "6a1d7b9f-7d2b-4b4a-8d54-3d2a8d4f3b21",
  bobProfile: "7b2e8c0a-8e3c-4c5b-9e65-4e3b9e5a4c32",
  yearly: "e1000000-0000-4000-8000-000000000000",
  reports: [1, 2, 3, 4, 5].map((n) => `e1000000-0000-4000-8000-00000000000${n}`),
  sibling: "e1000000-0000-4000-8000-000000000009",
  bob: "e1000000-0000-4000-8000-000000000010",
  queued: "e1000000-0000-4000-8000-000000000011",
}));

const store = vi.hoisted(() => {
  type Report = {
    id: string;
    owner: string;
    profileId: string;
    status: string;
    date: string;
    episodeId: string | null;
    markerCount?: number;
  };
  type Episode = {
    id: string;
    profileId: string;
    name: string;
    startedOn: string;
    endedOn: string | null;
    note: string | null;
    summary: { hash: string; sentences: string[] | null } | null;
  };
  type Marker = { markerKey: string; value: number; unit: string; status: string };
  const reports: Report[] = [];
  const jobs: { userId?: string; outputTokens: number }[] = [];
  const episodes: Episode[] = [];
  const markers = new Map<string, Marker[]>();
  const dismissed = new Map<string, string>();
  const owners: Record<string, string> = {};
  const create = vi.fn();
  const ownerOf = (profileId: string) => owners[profileId];
  return {
    reports,
    failedSaves: 0,
    episodes,
    markers,
    dismissed,
    owners,
    create,
    drafts: [] as string[],
    jobs,
    listJobsThisMonth: async () => structuredClone(jobs),
    profilesRepo: {
      findProfileById: async (owner: string, id: string) =>
        ownerOf(id) === owner ? { id, isSelf: true } : undefined,
    },
    findingsRepo: {
      findVisit: async (reportId: string) => {
        const report = reports.find(({ id }) => id === reportId)!;
        return {
          profileId: report.profileId,
          patterns: [],
          visit: {
            date: report.date,
            labName: "Made-up Diagnostics",
            markers: (markers.get(reportId) ?? []).map((row) => ({
              ...row,
              valueText: null,
              calibratedLow: 0.5,
              calibratedHigh: 2.5,
            })),
            studies: [],
          },
        };
      },
    },
    repo: {
      listEpisodes: async (profileId: string) =>
        episodes
          .filter((episode) => episode.profileId === profileId)
          .map(({ id, name, startedOn, endedOn, note }) => ({
            id,
            name,
            startedOn,
            endedOn,
            note,
            reportIds: reports.filter((r) => r.episodeId === id).map((r) => r.id),
          })),
      listFreeReports: async (profileId: string) =>
        reports
          .filter((r) => r.profileId === profileId && r.status === "done" && !r.episodeId)
          .map(({ id, date }) => ({ id, date })),
      findDismissedOn: async (profileId: string) => dismissed.get(profileId) ?? null,
      saveDismissedOn: async (profileId: string, date: string) => {
        dismissed.set(profileId, date);
      },
      listOwnedReports: async (owner: string, wanted: string[]) =>
        reports.filter((r) => wanted.includes(r.id) && r.owner === owner),
      insertEpisode: async (
        row: Pick<Episode, "profileId" | "name" | "note">,
        reportIds: string[],
      ) => {
        const id = `f0000000-0000-4000-8000-00000000000${episodes.length + 1}`;
        const selected = reports.filter(
          (r) => r.profileId === row.profileId && reportIds.includes(r.id),
        );
        const startedOn = selected.map(({ date }) => date).toSorted()[0];
        if (!startedOn) return null;
        episodes.push({ ...row, id, startedOn, endedOn: null, summary: null });
        for (const report of selected) {
          report.episodeId = id;
        }
        return { id };
      },
      findOwnedEpisode: async (owner: string, id: string) => {
        const episode = episodes.find((row) => row.id === id);
        return episode && ownerOf(episode.profileId) === owner ? { ...episode } : undefined;
      },
      updateEpisode: async (id: string, patch: Partial<Episode>) => {
        const episode = episodes.find((row) => row.id === id)!;
        for (const [key, value] of Object.entries(patch)) {
          if (value !== undefined) Object.assign(episode, { [key]: value });
        }
      },
      deleteEpisode: async (_owner: string, id: string) => {
        const index = episodes.findIndex((row) => row.id === id);
        if (index < 0) return;
        episodes.splice(index, 1);
        for (const report of reports.filter((r) => r.episodeId === id)) report.episodeId = null;
      },
      listEpisodeReports: async (episodeId: string) =>
        reports
          .filter((r) => r.episodeId === episodeId && r.status === "done")
          .toSorted((a, b) => a.date.localeCompare(b.date))
          .map(({ id, markerCount }) => ({ id, markerCount: markerCount ?? 0 })),
      setReportEpisode: async (
        _owner: string,
        reportId: string,
        episodeId: string | null,
        leftEpisode: (previousId: string | null | undefined) => previousId is string,
      ) => {
        const report = reports.find((r) => r.id === reportId);
        if (!report) return;
        const left = episodes.find((row) => row.id === report.episodeId);
        report.episodeId = episodeId;
        const oldest = (id: string) =>
          reports
            .filter((r) => r.episodeId === id)
            .map((r) => r.date)
            .sort()[0];
        if (leftEpisode(left?.id) && left) {
          left.summary = null;
          left.startedOn = oldest(left.id) ?? left.startedOn;
        }
        const target = episodes.find((row) => row.id === episodeId);
        if (target && report.date < target.startedOn) target.startedOn = report.date;
      },
      saveSummary: async (id: string, summary: Episode["summary"]) => {
        if (store.failedSaves > 0) {
          store.failedSaves--;
          throw new Error("Save failed");
        }
        episodes.find((row) => row.id === id)!.summary = summary;
      },
    },
  };
});

vi.mock("../reports/reports.repo.js", () => ({
  findReportById: async (owner: string, id: string) =>
    store.reports.find((row) => row.id === id && store.owners[row.profileId] === owner),
  deleteReport: async (owner: string, id: string) => {
    const index = store.reports.findIndex(
      (row) => row.id === id && store.owners[row.profileId] === owner,
    );
    return { deletedCount: index < 0 ? 0 : store.reports.splice(index, 1).length };
  },
}));
vi.mock("../storage-deletions/storage-deletions.repo.js", () => ({
  listRemovablePaths: async () => [],
}));
vi.mock("../profiles/profiles.repo.js", () => store.profilesRepo);
vi.mock("../findings/findings.repo.js", () => store.findingsRepo);
vi.mock("../spend/spend.repo.js", () => ({
  countDraftsLastDay: async (userId: string) =>
    store.drafts.filter((owner) => owner === userId).length,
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
vi.mock("../trends/trends.repo.js", () => ({
  listDoneReports: async (owner: string, profileId: string) =>
    store.reports
      .filter((r) => r.owner === owner && r.profileId === profileId && r.status === "done")
      .map(({ id, date }) => ({ id, collectedAt: date, score: null, labNames: [] })),
  listMarkerRows: async () => [],
}));
vi.mock("../links/links.repo.js", () => ({ listProfileLinks: async () => [] }));
vi.mock("../year-review/year-review.repo.js", () => ({
  findIntro: async () => null,
  saveIntro: async () => {},
}));
vi.mock("./episodes.repo.js", () => store.repo);
vi.mock("../../lib/anthropic.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../lib/anthropic.js")>()),
  anthropic: { messages: { create: store.create } },
}));

const app = new Hono<AuthEnv>()
  .use(async (c, next) => {
    c.set("userId", c.req.header("x-user") ?? "alice");
    await next();
  })
  .route("/profiles", profileEpisodesRoutes)
  .route("/reports", reportsRoutes)
  .route("/profiles", yearReviewRoutes)
  .route("/episodes", episodesRoutes)
  .route("/reports", reportEpisodeRoutes)
  .onError(handleError);

type Body = {
  id: string;
  episodeId: string | null;
  episodes: object[];
  proposal: { to: string } | null;
  timeline: { date: string; markerCount: number }[];
  repeated: object[];
  summary: string[];
};

async function call(method: string, path: string, body?: unknown, user = "alice") {
  const res = await app.request(path, {
    method,
    headers: { "content-type": "application/json", "x-user": user },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, body: (res.status === 204 ? {} : await res.json()) as Body };
}

function summary(sentences: { text: string; citedKeys: string[] }[], name = "write_summary") {
  return {
    content: [{ type: "tool_use", id: "toolu_1", name, input: { sentences } }],
    stop_reason: "tool_use",
    usage: { input_tokens: 1200, output_tokens: 90 },
  };
}

const goodSummary = [
  { text: "This episode has five reports over six weeks.", citedKeys: [] },
  { text: "TSH moved from risk status to optimal status.", citedKeys: ["tsh"] },
];
const dates = ["2025-02-03", "2025-02-10", "2025-02-24", "2025-03-03", "2025-03-17"];
const tsh = [4.6, 3.9, 3.1, 2.8, 2.4];
const note = "Made-up private reason the doctor gave";

function report(id: string, date: string, extra: Partial<(typeof store.reports)[number]> = {}) {
  return {
    id,
    owner: "alice",
    profileId: ids.profile,
    status: "done",
    date,
    episodeId: null,
    ...extra,
  };
}

async function createWorkup() {
  const { body } = await call("POST", `/profiles/${ids.profile}/episodes`, {
    name: "Thyroid workup",
    note,
    reportIds: ids.reports,
  });
  return body.id as string;
}

beforeEach(() => {
  store.drafts.length = 0;
  store.jobs.length = 0;
  store.failedSaves = 0;
  store.reports.splice(0);
  store.episodes.splice(0);
  store.markers.clear();
  store.dismissed.clear();
  Object.assign(store.owners, {
    [ids.profile]: "alice",
    [ids.otherProfile]: "alice",
    [ids.bobProfile]: "bob",
  });
  store.create.mockReset();
  store.create.mockResolvedValue(summary(goodSummary));
  store.reports.push(
    report(ids.yearly, "2024-09-10"),
    ...ids.reports.map((id, index) => report(id, dates[index]!)),
    report(ids.sibling, "2025-03-01", { profileId: ids.otherProfile }),
    report(ids.bob, "2025-03-01", { owner: "bob", profileId: ids.bobProfile }),
    report(ids.queued, "2025-03-20", { status: "queued" }),
  );
  ids.reports.forEach((id, index) =>
    store.markers.set(id, [
      {
        markerKey: "tsh",
        value: tsh[index]!,
        unit: "µIU/mL",
        status: index < 2 ? "risk" : "watch",
      },
    ]),
  );
});

describe("proposal", () => {
  test("five done reports in six weeks give a proposal without the yearly report", async () => {
    const { status, body } = await call("GET", `/profiles/${ids.profile}/episodes`);
    expect(status).toBe(200);
    expect(body).toEqual({
      episodes: [],
      proposal: { reportIds: ids.reports, from: "2025-02-03", to: "2025-03-17" },
    });
  });

  test("a named proposal becomes an open episode that starts on its oldest report, and the proposal goes", async () => {
    const id = await createWorkup();
    const { body } = await call("GET", `/profiles/${ids.profile}/episodes`);
    expect(body.proposal).toBeNull();
    expect(body.episodes).toEqual([
      {
        id,
        name: "Thyroid workup",
        startedOn: "2025-02-03",
        endedOn: null,
        note,
        reportIds: ids.reports,
      },
    ]);
  });

  test("a dismissed proposal stays hidden until a later report joins the run", async () => {
    const dismissed = await call("POST", `/profiles/${ids.profile}/episodes/dismiss`);
    expect(dismissed.body.proposal).toBeNull();
    store.reports.push(report("e1000000-0000-4000-8000-000000000012", "2025-03-30"));
    const { body } = await call("GET", `/profiles/${ids.profile}/episodes`);
    expect(body.proposal?.to).toBe("2025-03-30");
  });
});

describe("ownership", () => {
  test("another user's profile, episode or report answers 404", async () => {
    const id = await createWorkup();
    expect((await call("GET", `/profiles/${ids.profile}/episodes`, undefined, "bob")).status).toBe(
      404,
    );
    expect((await call("GET", `/episodes/${id}`, undefined, "bob")).status).toBe(404);
    expect((await call("PATCH", `/episodes/${id}`, { name: "Mine" }, "bob")).status).toBe(404);
    expect((await call("DELETE", `/episodes/${id}`, undefined, "bob")).status).toBe(404);
    expect((await call("PUT", `/reports/${ids.bob}/episode`, { episodeId: id })).status).toBe(404);
    const steal = await call("POST", `/profiles/${ids.profile}/episodes`, {
      name: "Workup",
      reportIds: [ids.bob],
    });
    expect(steal.status).toBe(404);
  });

  test("a report of another person or an unread report cannot join an episode", async () => {
    const id = await createWorkup();
    const join = (reportId: string) =>
      call("PUT", `/reports/${reportId}/episode`, { episodeId: id });
    expect((await join(ids.sibling)).status).toBe(422);
    expect((await join(ids.queued)).status).toBe(422);
    expect(store.reports.find((r) => r.id === ids.sibling)?.episodeId).toBeNull();
  });
});

async function queueBehindIntro(id: string) {
  vi.useFakeTimers();
  const sentences = [{ text: "This review covers six reports.", citedKeys: [] }];
  const intro = summary(sentences, "write_intro");
  let release!: () => void;
  const pending = new Promise<void>((resolve) => {
    release = resolve;
  });
  store.create.mockReturnValueOnce(pending.then(() => intro));
  const review = call("POST", `/profiles/${ids.profile}/year-review/intro`);
  onTestFinished(async () => {
    vi.useRealTimers();
    release();
    await review;
  });
  await vi.advanceTimersByTimeAsync(0);
  expect(store.create).toHaveBeenCalledTimes(1);
  const page = call("GET", `/episodes/${id}`);
  await vi.advanceTimersByTimeAsync(0);
  return { release, review, page };
}

describe("episode page", () => {
  test.each(["success", "another 503"])(
    "the summary uses one draft and counts both calls after a 503 followed by %s",
    async (outcome) => {
      const user = `summary-503-${outcome}`;
      const id = await createWorkup();
      store.owners[ids.profile] = user;
      for (let i = 0; i < 4; i++) recordClaudeFailure(user);
      const failed = outcome === "another 503";
      const error = new Anthropic.APIError(503, {}, "Busy", new Headers());
      store.create.mockRejectedValueOnce(error);
      if (failed) store.create.mockRejectedValueOnce(error);

      const { status, body } = await call("GET", `/episodes/${id}`, undefined, user);
      expect(status).toBe(200);
      if (failed) {
        expect(body.summary).toEqual([
          "This episode has 5 reports over 42 days.",
          "1 marker has more than one value.",
          "1 of them is improving.",
        ]);
        expect(store.episodes[0]!.summary).toBeNull();
      } else {
        expect(body.summary).toEqual(goodSummary.map(({ text }) => text));
      }
      expect(store.create).toHaveBeenCalledTimes(2);
      expect(store.create.mock.calls[1]).toEqual(store.create.mock.calls[0]);
      expect(store.drafts).toEqual([user]);
      const narrative = stepUsage(env.ANTHROPIC_NARRATIVE_MODEL);
      addUnrecordedCall(narrative, store.create.mock.calls[0]![0]);
      if (failed) addUnrecordedCall(narrative, store.create.mock.calls[1]![0]);
      else Object.assign(narrative, { inputTokens: 1200, outputTokens: 90 });
      expect(store.jobs).toMatchObject([{ userId: user, draft: true, usage: { narrative } }]);
      expect(atClaudeFailureLimit(user)).toBe(failed);
    },
  );

  test("cycling report membership stops at 20 paid summaries", async () => {
    const id = await createWorkup();
    const open = () => call("GET", `/episodes/${id}`);
    const change = (episodeId: string | null) =>
      call("PUT", `/reports/${ids.reports[4]}/episode`, { episodeId });
    const paid = goodSummary.map(({ text }) => text);
    for (let i = 0; i < 10; i++) {
      expect((await open()).body.summary).toEqual(paid);
      await change(null);
      expect((await open()).body.summary).toEqual(paid);
      await change(id);
    }
    expect(store.create).toHaveBeenCalledTimes(20);
    expect(store.drafts).toHaveLength(20);
    const saved = store.episodes[0]!.summary;
    expect((await open()).body.summary).toEqual([
      "This episode has 5 reports over 42 days.",
      "1 marker has more than one value.",
      "1 of them is improving.",
    ]);
    expect(store.episodes[0]!.summary).toBe(saved);
    await change(null);
    expect((await open()).body.summary).toEqual([
      "This episode has 4 reports over 28 days.",
      "1 marker has more than one value.",
      "1 of them is improving.",
    ]);
    expect(store.episodes[0]!.summary).toBeNull();
    expect(store.create).toHaveBeenCalledTimes(20);
    expect(store.jobs).toHaveLength(20);
  });

  test("an intro uses the last summary slot for only its account", async () => {
    store.drafts.push(...Array<string>(19).fill("alice"));
    const id = await createWorkup();
    store.create.mockResolvedValueOnce(
      summary([{ text: "This review covers six reports.", citedKeys: [] }], "write_intro"),
    );
    expect((await call("POST", `/profiles/${ids.profile}/year-review/intro`)).status).toBe(200);
    const page = await call("GET", `/episodes/${id}`);
    expect(page.body.summary[0]).toBe("This episode has 5 reports over 42 days.");
    expect(store.episodes[0]!.summary).toBeNull();
    expect(store.create).toHaveBeenCalledOnce();

    const bob = await call(
      "POST",
      `/profiles/${ids.bobProfile}/episodes`,
      { name: "Visit", reportIds: [ids.bob] },
      "bob",
    );
    store.create.mockResolvedValueOnce(summary([{ text: "One visit.", citedKeys: [] }]));
    const other = await call("GET", `/episodes/${bob.body.id}`, undefined, "bob");
    expect(other.body.summary).toEqual(["One visit."]);
    expect(store.drafts.at(-1)).toBe("bob");
  });

  test.each(["refusal", "max_tokens"])("a %s counts as a paid summary", async (reason) => {
    const id = await createWorkup();
    store.owners[ids.profile] = reason;
    store.drafts.push(...Array<string>(19).fill(reason));
    store.create.mockResolvedValueOnce({
      stop_reason: reason,
      content: [],
      usage: { input_tokens: 500, output_tokens: 10 },
    });
    await call("GET", `/episodes/${id}`, undefined, reason);
    await call("GET", `/episodes/${id}`, undefined, reason);
    expect(store.drafts).toHaveLength(20);
    expect(store.create).toHaveBeenCalledOnce();
    expect(store.episodes[0]!.summary).toBeNull();
  });

  test("five failed saves keep the paid summaries and pause further calls", async () => {
    const id = await createWorkup();
    const user = "summary-save";
    store.owners[ids.profile] = user;
    store.failedSaves = 5;

    const paid = goodSummary.map(({ text }) => text);
    for (let i = 0; i < 6; i++) {
      const { status, body } = await call("GET", `/episodes/${id}`, undefined, user);
      expect(status).toBe(200);
      expect(body.summary).toEqual(paid);
      if (i === 4) {
        await expect(currentEpisodeSummary(user, id)).resolves.toBeNull();
      }
    }
    await expect(currentEpisodeSummary(user, id)).resolves.toEqual(paid);
    store.markers.get(ids.reports[0]!)![0]!.value += 1;
    const { body } = await call("GET", `/episodes/${id}`, undefined, user);
    expect(body.summary[0]).toBe("This episode has 5 reports over 42 days.");
    expect(store.create).toHaveBeenCalledTimes(1);
    expect(await store.listJobsThisMonth()).toMatchObject([
      { userId: user, outputTokens: 90, draft: true },
    ]);
    await expect(userCostCentsLastDay(user)).resolves.toBeGreaterThan(0);
    await expect(userCostCentsLastDay("bob")).resolves.toBe(0);
  });

  test("two rejected summaries log both problems in order and return the engine summary", async ({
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
      .mockResolvedValueOnce(summary([{ text: "Retest TSH in six weeks.", citedKeys: ["tsh"] }]))
      .mockResolvedValueOnce(summary([{ text: "TSH fell; it improved.", citedKeys: ["tsh"] }]));
    const id = await createWorkup();
    const { body } = await call("GET", `/episodes/${id}`);

    expect(store.create).toHaveBeenCalledTimes(2);
    const retry = store.create.mock.calls[1]![0].messages[0].content[1].text as string;
    expect(retry).toBe(
      "Write the summary for this episode with the write_summary tool.\n\n" +
        "We rejected your previous write_summary call:\n" +
        '- "Retest TSH in six weeks." It suggests a test.\n' +
        "Call it again and fix every problem.",
    );
    expect(body.summary).toEqual([
      "This episode has 5 reports over 42 days.",
      "1 marker has more than one value.",
      "1 of them is improving.",
    ]);
    expect(lines).toEqual(["Episode summary rejected twice [ 'test_advice', 'semicolon' ]"]);
    expect(lines.join("\n")).not.toMatch(/tsh|ldl_cholesterol|LDL cholesterol/i);
  });

  test("the page shows the timeline, the repeated markers with a direction, and the summary", async () => {
    const id = await createWorkup();
    const { status, body } = await call("GET", `/episodes/${id}`);
    expect(status).toBe(200);
    expect(body.timeline.map((row) => row.date)).toEqual(dates);
    expect(body.repeated).toMatchObject([
      { markerKey: "tsh", direction: "improving", points: tsh.map((value) => ({ value })) },
    ]);
    expect(body.summary).toEqual(goodSummary.map(({ text }) => text));
  });

  test("the timeline gives each report the marker count of its title, not its number of marker rows", async () => {
    store.reports.find((r) => r.id === ids.reports[0])!.markerCount = 3;
    const id = await createWorkup();
    const { body } = await call("GET", `/episodes/${id}`);
    expect(body.timeline.map((row) => row.markerCount)).toEqual([3, 0, 0, 0, 0]);
  });

  test("the note and the episode name never reach the prompt", async () => {
    const id = await createWorkup();
    await call("GET", `/episodes/${id}`);
    const prompt = JSON.stringify(store.create.mock.calls);
    expect(store.create).toHaveBeenCalledTimes(1);
    expect(prompt).toContain("tsh | Thyroid stimulating hormone");
    expect(prompt).not.toContain(note);
    expect(prompt).not.toContain("Thyroid workup");
  });

  test("a summary saved during the wait is returned at timeout without another call", async () => {
    const id = await createWorkup();
    await call("GET", `/episodes/${id}`);
    const episode = store.episodes[0]!;
    const saved = episode.summary;
    expect(saved).not.toBeNull();
    episode.summary = null;
    store.create.mockClear();

    const { release, review, page } = await queueBehindIntro(id);
    episode.summary = saved;
    await vi.advanceTimersByTimeAsync(10_001);
    const { status, body } = await page;
    expect(status).toBe(200);
    expect(body.summary).toEqual(goodSummary.map(({ text }) => text));

    release();
    await review;
    await vi.advanceTimersByTimeAsync(0);
    expect(store.create).toHaveBeenCalledTimes(1);
  });

  test("a timeout returns an uncached engine summary of the current reports", async () => {
    const id = await createWorkup();
    const { release, review, page } = await queueBehindIntro(id);
    const removed = await call("PUT", `/reports/${ids.reports[2]}/episode`, { episodeId: null });
    expect(removed.status).toBe(200);
    store.episodes[0]!.summary = { hash: "old", sentences: ["Old."] };
    await vi.advanceTimersByTimeAsync(10_001);
    const { status, body } = await page;
    expect(status).toBe(200);
    expect(body.timeline.map((row) => row.date)).toEqual(dates.filter((_, index) => index !== 2));
    expect(body.summary).toEqual([
      "This episode has 4 reports over 42 days.",
      "1 marker has more than one value.",
      "1 of them is improving.",
    ]);

    release();
    await review;
    await vi.advanceTimersByTimeAsync(0);
    expect(store.create).toHaveBeenCalledTimes(1);
    const text = "This episode has four reports.";
    store.create.mockResolvedValueOnce(summary([{ text, citedKeys: [] }]));
    const reopened = await call("GET", `/episodes/${id}`);
    expect(reopened.body.summary).toEqual([text]);
    expect(store.create).toHaveBeenCalledTimes(2);
  });

  test("a report removed during the wait leaves the prompt and the episode page", async () => {
    const id = await createWorkup();
    const { release, page } = await queueBehindIntro(id);
    const removed = await call("PUT", `/reports/${ids.reports[0]}/episode`, { episodeId: null });
    expect(removed.status).toBe(200);
    const text = "This episode has four reports.";
    store.create.mockResolvedValueOnce(summary([{ text, citedKeys: [] }]));
    release();

    const { status, body } = await page;
    expect(status).toBe(200);
    expect(store.create).toHaveBeenCalledTimes(2);
    const facts = store.create.mock.calls[1]![0].messages[0].content[0].text as string;
    expect(facts).toContain("3.9");
    expect(facts).not.toContain("4.6");
    expect(body.summary).toEqual([text]);
    expect(body.timeline.map((row) => row.date)).toEqual(dates.slice(1));
    expect(body.repeated).toMatchObject([
      { markerKey: "tsh", points: tsh.slice(1).map((value) => ({ value })) },
    ]);
    await call("GET", `/episodes/${id}`);
    expect(store.create).toHaveBeenCalledTimes(2);
  });

  test("an episode emptied during the wait needs no Claude call", async () => {
    const id = await createWorkup();
    const { release, page } = await queueBehindIntro(id);
    for (const reportId of ids.reports) {
      await call("PUT", `/reports/${reportId}/episode`, { episodeId: null });
    }
    release();
    const { body } = await page;
    expect(body.timeline).toEqual([]);
    expect(body.summary).toEqual(["This episode has no reports yet."]);
    expect(store.create).toHaveBeenCalledTimes(1);
  });

  test("an episode deleted during the wait returns 404", async () => {
    const id = await createWorkup();
    const { release, page } = await queueBehindIntro(id);
    expect((await call("DELETE", `/episodes/${id}`)).status).toBe(204);
    expect(await call("GET", `/profiles/${ids.profile}/episodes`)).toMatchObject({
      status: 200,
      body: { episodes: [] },
    });
    release();
    expect((await page).status).toBe(404);
    expect(store.create).toHaveBeenCalledTimes(1);
  });

  test("a year review and an episode share one paid call near the monthly cap", async () => {
    const id = await createWorkup();
    store.jobs.push({ outputTokens: env.CLAUDE_MONTHLY_CAP_CENTS * 1000 - 1 });
    const { release, review, page } = await queueBehindIntro(id);
    release();

    expect((await review).status).toBe(200);
    const { status, body } = await page;
    expect(status).toBe(200);
    expect(body.summary[0]).toBe("This episode has 5 reports over 42 days.");
    expect(store.create).toHaveBeenCalledTimes(1);
  });

  test("parallel opens of one episode get the same summary with one Claude call", async () => {
    const id = await createWorkup();
    const responses = await Promise.all([
      call("GET", `/episodes/${id}`),
      call("GET", `/episodes/${id}`),
    ]);

    expect(store.create).toHaveBeenCalledTimes(1);
    for (const { status, body } of responses) {
      expect(status).toBe(200);
      expect(body.summary).toEqual(goodSummary.map(({ text }) => text));
    }
  });

  test("parallel episode opens for one account call Claude once near the monthly cap", async () => {
    const id = await createWorkup();
    const reports = store.reports.filter((row) => row.episodeId === id);
    for (const prefix of ["8", "9"]) {
      const episodeId = `${prefix}2000000-0000-4000-8000-000000000001`;
      store.episodes.push({ ...store.episodes[0]!, id: episodeId });
      for (const row of reports) {
        const reportId = prefix + row.id.slice(1);
        store.reports.push({ ...row, id: reportId, episodeId });
        store.markers.set(reportId, store.markers.get(row.id)!);
      }
    }
    store.jobs.push({ outputTokens: env.CLAUDE_MONTHLY_CAP_CENTS * 1000 - 1 });

    const responses = await Promise.all(
      store.episodes.map((episode) => call("GET", `/episodes/${episode.id}`)),
    );

    expect(store.create).toHaveBeenCalledTimes(1);
    expect(responses.map(({ status }) => status)).toEqual([200, 200, 200]);
    const fallback = "This episode has 5 reports over 42 days.";
    expect(responses.filter(({ body }) => body.summary[0] === fallback)).toHaveLength(2);
  });

  test("a retry saves the summary without calling Claude again after a failed save", async ({
    onTestFinished,
  }) => {
    const id = await createWorkup();
    store.drafts.push(...Array<string>(19).fill("alice"));
    const save = vi
      .spyOn(store.repo, "saveSummary")
      .mockRejectedValueOnce(new Error("Save failed"));
    onTestFinished(() => {
      save.mockRestore();
    });

    const first = await call("GET", `/episodes/${id}`);
    expect(first.status).toBe(200);
    const sentences = goodSummary.map(({ text }) => text);
    expect(first.body.summary).toEqual(sentences);
    expect((await store.repo.findOwnedEpisode("alice", id))?.summary).toBeNull();
    await expect(currentEpisodeSummary("alice", id)).resolves.toBeNull();
    expect(store.create).toHaveBeenCalledTimes(1);

    const retry = await call("GET", `/episodes/${id}`);

    expect(store.create).toHaveBeenCalledTimes(1);
    expect(retry).toMatchObject({ status: 200, body: { summary: sentences } });
    await expect(currentEpisodeSummary("alice", id)).resolves.toEqual(sentences);
    expect(await store.listJobsThisMonth()).toMatchObject([{ userId: "alice", outputTokens: 90 }]);
    await expect(userCostCentsLastDay("alice")).resolves.toBeGreaterThan(0);
    await expect(userCostCentsLastDay("bob")).resolves.toBe(0);
    expect(store.create).toHaveBeenCalledTimes(1);
  });

  test.each(ids.reports)("deleting visit %s discards the unsaved summary", async (reportId) => {
    const id = await createWorkup();
    const user = `summary-${reportId}`;
    store.owners[ids.profile] = user;
    store.failedSaves = 1;
    const open = () => call("GET", `/episodes/${id}`, undefined, user);
    expect(await open()).toMatchObject({
      status: 200,
      body: { summary: goodSummary.map(({ text }) => text) },
    });
    await expect(currentEpisodeSummary(user, id)).resolves.toBeNull();
    expect(store.create).toHaveBeenCalledTimes(1);

    const visit = store.reports.find((row) => row.id === reportId)!;
    const remove = () => call("DELETE", `/reports/${reportId}`, undefined, user);
    expect((await remove()).status).toBe(204);
    expect((await remove()).status).toBe(404);

    store.reports.push(visit);
    const fresh = [goodSummary[1]!];
    store.create.mockResolvedValueOnce(summary(fresh));
    const sentences = fresh.map(({ text }) => text);
    expect(await open()).toMatchObject({ status: 200, body: { summary: sentences } });
    await expect(currentEpisodeSummary(user, id)).resolves.toEqual(sentences);
    expect(store.create).toHaveBeenCalledTimes(2);
  });

  test("deleting an episode discards its unsaved summary", async () => {
    const id = await createWorkup();
    const save = vi.spyOn(store.repo, "saveSummary").mockRejectedValueOnce(new Error("Offline"));
    onTestFinished(() => save.mockRestore());
    expect((await call("GET", `/episodes/${id}`)).status).toBe(200);
    expect(store.create).toHaveBeenCalledTimes(1);
    expect(store.episodes[0]!.summary).toBeNull();

    expect((await call("DELETE", `/episodes/${id}`)).status).toBe(204);
    expect(await createWorkup()).toBe(id);
    expect((await call("GET", `/episodes/${id}`)).status).toBe(200);
    expect(store.create).toHaveBeenCalledTimes(2);
  });

  test("a second open with the same facts uses the cached summary and makes no call", async () => {
    const id = await createWorkup();
    await call("GET", `/episodes/${id}`);
    await call("PATCH", `/episodes/${id}`, { note: "Another made-up reason" });
    const { body } = await call("GET", `/episodes/${id}`);
    expect(store.create).toHaveBeenCalledTimes(1);
    expect(body.summary).toEqual(goodSummary.map(({ text }) => text));
  });

  test("a summary that suggests a test twice falls back to the engine text", async () => {
    store.create.mockResolvedValue(
      summary([{ text: "Retest TSH in six weeks.", citedKeys: ["tsh"] }]),
    );
    const id = await createWorkup();
    const { body } = await call("GET", `/episodes/${id}`);
    expect(store.create).toHaveBeenCalledTimes(2);
    expect(body.summary).toEqual([
      "This episode has 5 reports over 42 days.",
      "1 marker has more than one value.",
      "1 of them is improving.",
    ]);
  });
});

describe("changes", () => {
  test("an episode ends, opens again, and rejects an end date before its start", async () => {
    const id = await createWorkup();
    expect((await call("PATCH", `/episodes/${id}`, { endedOn: "2025-03-17" })).status).toBe(200);
    const list = () => call("GET", `/profiles/${ids.profile}/episodes`);
    const ended = { status: 200, body: { episodes: [{ id, endedOn: "2025-03-17" }] } };
    expect(await list()).toMatchObject(ended);
    expect((await call("PATCH", `/episodes/${id}`, { endedOn: "2025-01-01" })).status).toBe(422);
    expect(await list()).toMatchObject(ended);
    expect(await call("PATCH", `/episodes/${id}`, { endedOn: null })).toMatchObject({
      status: 200,
      body: { id },
    });
    expect(await list()).toMatchObject({
      status: 200,
      body: { episodes: [{ id, endedOn: null }] },
    });
    expect(await call("GET", `/episodes/${id}`)).toMatchObject({
      status: 200,
      body: { id, endedOn: null },
    });
  });

  test("a note over 200 characters is rejected", async () => {
    const res = await call("POST", `/profiles/${ids.profile}/episodes`, {
      name: "Workup",
      note: "a".repeat(201),
      reportIds: ids.reports,
    });
    expect(res.status).toBe(400);
  });

  test("a report leaves its episode and joins it again, and an older report moves the start back until it leaves", async () => {
    const id = await createWorkup();
    const path = `/reports/${ids.reports[0]}/episode`;
    expect((await call("PUT", path, { episodeId: null })).body).toEqual({ episodeId: null });
    expect(store.reports.find((r) => r.id === ids.reports[0])?.episodeId).toBeNull();
    await call("PUT", path, { episodeId: id });
    await call("PUT", `/reports/${ids.yearly}/episode`, { episodeId: id });
    expect(store.episodes[0]?.startedOn).toBe("2024-09-10");
    await call("PUT", `/reports/${ids.yearly}/episode`, { episodeId: null });
    expect(store.episodes[0]?.startedOn).toBe("2025-02-03");
  });

  test("assigning a report to its current episode preserves an earlier start date", async () => {
    const id = await createWorkup();
    store.episodes[0]!.startedOn = "2025-01-01";
    const result = await call("PUT", `/reports/${ids.reports[0]}/episode`, { episodeId: id });
    expect(result.body).toEqual({ episodeId: id });
    expect(store.episodes[0]?.startedOn).toBe("2025-01-01");
  });

  test("a deleted episode frees its reports", async () => {
    const id = await createWorkup();
    expect((await call("DELETE", `/episodes/${id}`)).status).toBe(204);
    expect(store.reports.every((r) => r.episodeId === null)).toBe(true);
    expect((await call("GET", `/episodes/${id}`)).status).toBe(404);
  });
});
