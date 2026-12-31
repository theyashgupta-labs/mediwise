import { buildEpisode, type EpisodeVisit } from "@mediwise/engine";
import fixture from "@mediwise/engine/fixtures/episode-workup.json" with { type: "json" };
import { beforeEach, expect, onTestFinished, test, vi } from "vitest";
import { AppError } from "../../common/errors.js";
import { env } from "../../config/env.js";
import { estimateTokens } from "../assistant/index.js";
import { purgePendingSaves, userCostCentsLastDay } from "../spend/index.js";
import { findOwnedEpisode, saveSummary } from "./episodes.repo.js";
import {
  currentEpisodeSummary,
  currentEpisodeSummaryHash,
  getEpisode,
} from "./episodes.service.js";

type Summary = { hash: string; sentences: string[] | null };
type StoredSummary = { summary: Summary; owner: string; reportIds: string[]; writes: number };
type Job = { userId: string; outputTokens: number; draft?: true };
const { create } = vi.hoisted(() => ({ create: vi.fn() }));
const jobs: Job[] = [];
const { countDraftsLastDay, insertLostUsage, recordUsage } = vi.hoisted(() => {
  async function recordUsage(userId: string, tokens: { outputTokens: number; estimate?: true }) {
    if (tokens.estimate) return;
    jobs.push(structuredClone({ userId, ...tokens }));
  }

  return {
    countDraftsLastDay: vi.fn(
      async (owner: string) => jobs.filter((job) => job.userId === owner && job.draft).length,
    ),
    insertLostUsage: vi.fn(recordUsage),
    recordUsage,
  };
});
const summaries = new Map<string, StoredSummary>();
const episodeKey = "user:episode";

vi.mock("../../lib/anthropic.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../lib/anthropic.js")>()),
  anthropic: { messages: { create } },
}));
vi.mock("../spend/spend.repo.js", () => ({
  countDraftsLastDay,
  listJobsThisMonth: async () => structuredClone(jobs),
  listUserJobsLastDay: async (owner: string) => jobs.filter((job) => job.userId === owner),
  listUserJobsLast30Days: async (owner: string) => jobs.filter((job) => job.userId === owner),
  listUserQuestionsLast30Days: async () => [],
  listQuestionsThisMonth: async () => [],
  deleteUsageEstimate: vi.fn(),
  insertLostUsage,
}));
vi.mock("../findings/findings.repo.js", () => ({
  findVisit: async (id: string) => ({ visit: visits.find(({ reportId }) => reportId === id) }),
}));
vi.mock("./episodes.repo.js", () => ({
  findOwnedEpisode: vi.fn(async (owner: string, id: string) => {
    if (owner !== "user" || id !== "episode") return undefined;
    return {
      id,
      profileId: "profile",
      startedOn: fixture.visits[0]!.date,
      summary: structuredClone(summaries.get(`${owner}:${id}`)?.summary ?? null),
    };
  }),
  listEpisodeReports: async () =>
    visits.map(({ reportId }) => ({
      id: reportId,
      title: reportTitles.get(reportId),
    })),
  saveSummary: vi.fn(async (id: string, summary: Summary, owner: string, reportIds: string[]) => {
    const key = `${owner}:${id}`;
    const present = visits.filter(({ reportId }) => reportIds.includes(reportId));
    if (present.length !== reportIds.length) return;
    const writes = (summaries.get(key)?.writes ?? 0) + 1;
    summaries.set(key, structuredClone({ summary, owner, reportIds, writes }));
  }),
}));

const reportTitles = new Map<string, string>();
let visits: EpisodeVisit[];
const prose = "TSH moved from watch status to optimal status.";

beforeEach(() => {
  create.mockReset();
  summaries.clear();
  reportTitles.clear();
  jobs.length = 0;
  visits = structuredClone(fixture.visits) as EpisodeVisit[];
  const input = { sentences: [{ text: prose, citedKeys: ["tsh"] }] };
  create.mockResolvedValue({
    content: [{ type: "tool_use", name: "write_summary", input }],
    stop_reason: "tool_use",
    usage: { input_tokens: 1200, output_tokens: 90 },
  });
});

test("the hard stop returns the engine summary without calling Claude or saving the summary", async () => {
  const previous = env.CLAUDE_HARD_STOP;
  onTestFinished(() => {
    env.CLAUDE_HARD_STOP = previous;
  });
  env.CLAUDE_HARD_STOP = true;
  visits = [visits[1]!];

  const page = await getEpisode("user", "episode");

  expect(create).not.toHaveBeenCalled();
  expect(page.summary).toEqual([
    "This episode has 1 report from one day.",
    "1 result has watch or risk status and one value only.",
  ]);
  expect(summaries.size).toBe(0);
});

test("the read-only summary hash matches generation and changes with the visits", async () => {
  const hash = await currentEpisodeSummaryHash("user", "episode");
  expect(hash).toMatch(/^[a-f0-9]{64}$/);
  expect(create).not.toHaveBeenCalled();
  expect(summaries.size).toBe(0);
  expect((await getEpisode("user", "episode")).summary).toEqual([prose]);
  expect(summaries.get(episodeKey)?.summary).toEqual({ hash, sentences: [prose] });
  await expect(currentEpisodeSummary("user", "episode")).resolves.toEqual([prose]);
  expect((await getEpisode("user", "episode")).summary).toEqual([prose]);
  expect(create).toHaveBeenCalledOnce();
  visits.shift();
  await expect(currentEpisodeSummary("user", "episode")).resolves.toBeNull();
  expect(await currentEpisodeSummaryHash("user", "episode")).not.toBe(hash);
});

test("a missing episode or one without prompt input has no summary hash", async () => {
  expect(await currentEpisodeSummaryHash("user", "gone")).toBeNull();
  visits = [];
  expect(await currentEpisodeSummaryHash("user", "episode")).toBeNull();
});

function sentPrompt() {
  expect(create).toHaveBeenCalledOnce();
  const request = create.mock.calls[0]![0] as {
    system: { text: string }[];
    messages: { content: { text: string }[] }[];
    tools: { name: string }[];
  };
  const facts = request.messages[0]!.content[0]!.text;
  const tool = request.tools[0]!;
  expect(tool.name).toBe("write_summary");
  const tokens = estimateTokens(request.system[0]!.text + facts + JSON.stringify(tool));
  expect(tokens).toBeLessThanOrEqual(10_000);
  return { facts, tool };
}

test("Claude receives all five workup reports and the summary has no extra sentence.", async () => {
  const page = await getEpisode("user", "episode");
  const { facts } = sentPrompt();
  expect(facts).toMatch(/^Episode: 5 reports from 2025-02-03 to 2025-03-17\./);
  expect(facts).toContain("4.6 µIU/mL (risk)");
  expect(facts).toContain("study_c | 2025-03-17");
  expect(page.summary).toEqual([prose]);
});

test("Reversing marker and measurement rows keeps the facts, hash and cached summary.", async () => {
  const measurements = visits[1]!.studies[0]!.measurements;
  measurements.push(
    { key: "spleen_length", value: 14, unit: "cm", status: "watch" },
    { key: "liver_length", value: 18, unit: "cm", status: "risk" },
  );
  const hash = await currentEpisodeSummaryHash("user", "episode");
  await getEpisode("user", "episode");
  const { facts } = sentPrompt();
  expect(facts.match(/^\w+(?= \|)/gm)).toEqual([
    "insulin_fasting",
    "lh",
    "testosterone_total",
    "tsh",
    "anti_tpo",
    "hba1c",
    "liver_length",
    "spleen_length",
    "study_a",
    "study_b",
    "study_c",
  ]);

  for (const visit of visits) visit.markers.reverse();
  measurements.reverse();
  expect(await currentEpisodeSummaryHash("user", "episode")).toBe(hash);
  expect((await getEpisode("user", "episode")).summary).toEqual([prose]);
  expect(create).toHaveBeenCalledOnce();
  expect(jobs).toMatchObject([{ userId: "user", outputTokens: 90 }]);

  summaries.clear();
  reportTitles.clear();
  create.mockClear();
  await getEpisode("user", "episode");
  expect(sentPrompt().facts).toBe(facts);
});

test("Reversing duplicate markers and measurements reuses one paid summary.", async () => {
  const markers = visits[0]!.markers;
  markers.push({ ...markers[0]!, value: 81 });
  const measurements = visits[1]!.studies[0]!.measurements;
  measurements.push(
    { key: "liver_length", value: 18, unit: "cm", status: "risk" },
    { key: "liver_length", value: 19, unit: "cm", status: "risk" },
    { key: "spleen_length", value: 14, unit: "cm", status: "watch" },
    { key: "spleen_length", value: 15, unit: "cm", status: null },
  );
  const page = await getEpisode("user", "episode");
  expect(page.repeated).toEqual(buildEpisode(visits).repeated);
  expect(sentPrompt().facts).toContain("14 cm | watch");
  markers.reverse();
  measurements.reverse();
  const cached = await getEpisode("user", "episode");
  expect(cached.summary).toEqual([prose]);
  expect(cached.repeated).toEqual(buildEpisode(visits).repeated);
  expect(create).toHaveBeenCalledOnce();
  expect(jobs).toMatchObject([{ userId: "user", outputTokens: 90 }]);

  summaries.clear();
  reportTitles.clear();
  create.mockClear();
  await getEpisode("user", "episode");
  expect(sentPrompt().facts).toContain("14 cm | watch");
});

test.each([
  {
    rule: "a status beats no status",
    status: "risk" as const,
    other: { value: 9.6, valueText: null },
    expected: "4.6 µIU/mL (risk)",
  },
  {
    rule: "a number beats text when neither row has a status",
    status: null,
    other: { value: null, valueText: "Detected" },
    expected: "4.6 µIU/mL (no status)",
  },
])("Duplicate rows share one paid summary when $rule", async ({ status, other, expected }) => {
  const markers = visits[0]!.markers;
  const tsh = markers.find(({ markerKey }) => markerKey === "tsh")!;
  tsh.status = status;
  markers.push({ ...tsh, ...other, status: null });

  await getEpisode("user", "episode");
  expect(sentPrompt().facts).toContain(expected);
  markers.reverse();
  expect((await getEpisode("user", "episode")).summary).toEqual([prose]);
  expect(create).toHaveBeenCalledOnce();
  expect(jobs).toMatchObject([{ userId: "user", outputTokens: 90 }]);
});

test.each([5, 4])(
  "Only the newest three of %i reports fit and the cached summary keeps the notice.",
  async (count) => {
    visits[1]!.studies[0]!.impression = "Older study. ".repeat(1000);
    visits[2]!.studies[0]!.impression = "Neck study. ".repeat(1000);
    visits = visits.slice(-count);

    const page = await getEpisode("user", "episode");
    const { facts, tool } = sentPrompt();
    expect(facts.split("\n")[0]).toContain(`newest 3 of ${count} reports`);
    expect(facts).not.toContain("Older study");
    expect(facts).not.toContain("4.6 µIU/mL");
    expect(facts).toContain("study_a | 2025-02-24");
    expect(facts).toContain("study_b | 2025-03-17");
    expect(JSON.stringify(tool)).not.toContain("study_c");
    expect(page.timeline).toHaveLength(count);
    expect(page.repeated).toEqual(buildEpisode(visits).repeated);
    const notice =
      count === 5
        ? "The summary does not include the 2 oldest reports."
        : "The summary does not include the oldest report.";
    expect(page.summary).toEqual([prose, notice]);
    const reportIds = visits.map(({ reportId }) => reportId);
    expect(summaries.get(episodeKey)).toMatchObject({
      owner: "user",
      reportIds,
      summary: { sentences: [prose, notice] },
    });
    expect(await currentEpisodeSummary("user", "episode")).toEqual([prose, notice]);
    const cached = await getEpisode("user", "episode");
    expect(cached.summary).toEqual(page.summary);
    expect(create).toHaveBeenCalledOnce();
    expect(jobs).toMatchObject([{ userId: "user", outputTokens: 90 }]);
  },
);

test("An oversized report gets an engine summary without a call, save or charge.", async () => {
  visits = [visits[1]!];
  visits[0]!.studies[0]!.impression = "Older study. ".repeat(2000);

  const page = await getEpisode("user", "episode");
  expect(create).not.toHaveBeenCalled();
  expect(summaries.size).toBe(0);
  expect(jobs).toEqual([]);
  await expect(userCostCentsLastDay("user")).resolves.toBe(0);
  expect(page.summary).toEqual(["This episode has 1 report from one day."]);
});

test("An oversized newest report clears the stored summary only once.", async () => {
  const hash = await currentEpisodeSummaryHash("user", "episode");
  expect(hash).toBeTruthy();
  const reportIds = visits.map(({ reportId }) => reportId);
  summaries.set(episodeKey, {
    summary: { hash: hash!, sentences: [prose] },
    owner: "user",
    reportIds,
    writes: 0,
  });
  await expect(currentEpisodeSummary("user", "episode")).resolves.toEqual([prose]);
  const newest = visits.at(-1)!.studies[0]!;
  const original = newest.impression;
  newest.impression = "Newest study. ".repeat(2000);

  const page = await getEpisode("user", "episode");
  expect(page.summary[0]).toBe("This episode has 5 reports over 42 days.");
  const cleared = {
    summary: { hash: "", sentences: null },
    owner: "user",
    reportIds,
    writes: 1,
  };
  expect(summaries).toEqual(new Map([[episodeKey, cleared]]));

  const second = await getEpisode("user", "episode");
  expect(second.summary).toEqual(page.summary);
  expect(summaries).toEqual(new Map([[episodeKey, cleared]]));
  newest.impression = original;
  await expect(currentEpisodeSummary("user", "episode")).resolves.toBeNull();
  expect(create).not.toHaveBeenCalled();
  expect(jobs).toEqual([]);
  await expect(userCostCentsLastDay("user")).resolves.toBe(0);
});

test.each([
  { outcome: "a successful save", calls: 1, saves: 1 },
  { outcome: "rejected text", calls: 2, saves: 1 },
  { outcome: "failed generation", calls: 1, saves: 0 },
  { outcome: "the draft limit", calls: 0, saves: 0 },
  { outcome: "a failed save", calls: 1, saves: 1 },
  { outcome: "a refused save", calls: 1, saves: 1 },
])("the summary excludes a report deleted during $outcome", async ({ outcome, calls, saves }) => {
  purgePendingSaves("user");
  onTestFinished(() => purgePendingSaves("user"));
  vi.mocked(countDraftsLastDay).mockReset();
  vi.mocked(insertLostUsage).mockReset();
  vi.mocked(saveSummary).mockReset();
  let signalPaused!: () => void;
  let resume!: () => void;
  const paused = new Promise<void>((resolve) => {
    signalPaused = resolve;
  });
  const released = new Promise<void>((resolve) => {
    resume = resolve;
  });
  async function pause() {
    signalPaused();
    await released;
  }
  const generate = create.getMockImplementation()!;
  const usage = { input_tokens: 1200, output_tokens: 90 };
  if (outcome === "a successful save") {
    vi.mocked(insertLostUsage).mockImplementationOnce(async (userId, tokens) => {
      await pause();
      await recordUsage(userId, tokens);
    });
  } else if (outcome === "the draft limit") {
    vi.mocked(countDraftsLastDay).mockImplementationOnce(async () => {
      await pause();
      return 20;
    });
  } else {
    create.mockImplementation(async (...args) => {
      await pause();
      if (outcome === "rejected text") return { content: [], stop_reason: "end_turn", usage };
      if (outcome === "failed generation") return { content: [], stop_reason: "max_tokens", usage };
      return generate(...args);
    });
    if (outcome === "a failed save") {
      vi.mocked(saveSummary).mockRejectedValueOnce(new Error("Save failed"));
    }
  }

  const deleted = visits[1]!;
  reportTitles.set(deleted.reportId, "Synthetic scan title");
  const pending = getEpisode("user", "episode");
  await paused;
  const savedBeforeDeletion = summaries.get(episodeKey);
  visits.splice(1, 1);
  summaries.delete(episodeKey);
  purgePendingSaves(deleted.reportId, "reports:profile");
  resume();
  const page = await pending;

  expect(savedBeforeDeletion?.summary.sentences).toEqual(
    outcome === "a successful save" ? [prose] : undefined,
  );
  expect(summaries.size).toBe(0);
  expect(page.timeline.map(({ reportId }) => reportId)).toEqual(
    visits.map(({ reportId }) => reportId),
  );
  expect(page.summary[0]).toBe("This episode has 4 reports over 42 days.");
  const body = JSON.stringify(page);
  const removed = [
    deleted.reportId,
    deleted.date,
    "Synthetic scan title",
    "34 mm simple cyst",
    prose,
  ];
  for (const text of removed) {
    expect(body).not.toContain(text);
  }
  expect(create).toHaveBeenCalledTimes(calls);
  expect(saveSummary).toHaveBeenCalledTimes(saves);
  expect(jobs).toHaveLength(calls ? 1 : 0);
  if (calls) {
    expect(jobs).toMatchObject([{ userId: "user", outputTokens: 90 * calls, draft: true }]);
  }
});

test.each(["disappears", "has no reports", "cannot be loaded"])(
  "the episode returns the usual response when it %s after generation",
  async (outcome) => {
    const error = new Error("Read failed");
    const generate = create.getMockImplementation()!;
    create.mockImplementationOnce((...args) => {
      visits = [];
      if (outcome === "disappears") {
        vi.mocked(findOwnedEpisode).mockResolvedValueOnce(undefined);
      } else if (outcome === "cannot be loaded") {
        vi.mocked(findOwnedEpisode).mockRejectedValueOnce(error).mockRejectedValueOnce(error);
      }
      return generate(...args);
    });

    const pending = getEpisode("user", "episode");
    if (outcome === "disappears") {
      await expect(pending).rejects.toMatchObject({ status: 404 });
    } else if (outcome === "has no reports") {
      await expect(pending).resolves.toMatchObject({
        timeline: [],
        summary: ["This episode has no reports yet."],
      });
    } else {
      await expect(pending).rejects.toBeInstanceOf(AppError);
      await expect(pending).rejects.toMatchObject({
        message: "Internal Server Error",
        status: 500,
        extensions: { code: "episode_validation_failed" },
      });
    }
    expect(create).toHaveBeenCalledOnce();
    expect(jobs).toHaveLength(1);
  },
);

test.each([1, 2])(
  "an uncached draft with %i failed validation reads never calls Claude again",
  async (failedReads) => {
    const lookup = vi.mocked(findOwnedEpisode);
    const previousReads = lookup.mock.calls.length;
    const deleted = visits[1]!;
    reportTitles.set(deleted.reportId, "Synthetic scan title");
    create.mockImplementationOnce(async () => {
      visits.splice(1, 1);
      for (let i = 0; i < failedReads; i++) {
        lookup.mockRejectedValueOnce(new Error("Read failed"));
      }
      return {
        content: [],
        stop_reason: "max_tokens",
        usage: { input_tokens: 1200, output_tokens: 90 },
      };
    });

    const pending = getEpisode("user", "episode");
    if (failedReads === 1) {
      const page = await pending;
      expect(page.timeline.map(({ reportId }) => reportId)).toEqual(
        visits.map(({ reportId }) => reportId),
      );
      expect(page.summary[0]).toBe("This episode has 4 reports over 42 days.");
      const body = JSON.stringify(page);
      expect(body).not.toContain(deleted.reportId);
      expect(body).not.toContain("Synthetic scan title");
      expect(body).not.toContain("34 mm simple cyst");
    } else {
      await expect(pending).rejects.toBeInstanceOf(AppError);
      await expect(pending).rejects.toMatchObject({
        message: "Internal Server Error",
        status: 500,
        extensions: { code: "episode_validation_failed" },
      });
    }
    expect(lookup.mock.calls).toHaveLength(previousReads + 4);
    expect(create).toHaveBeenCalledOnce();
    expect(summaries.size).toBe(0);
    expect(jobs).toHaveLength(1);
  },
);
