import { buildEpisode, type EpisodeVisit } from "@mediwise/engine";
import fixture from "@mediwise/engine/fixtures/episode-workup.json" with { type: "json" };
import { beforeEach, expect, onTestFinished, test, vi } from "vitest";
import { env } from "../../config/env.js";
import { estimateTokens } from "../assistant/index.js";
import { userCostCentsLastDay } from "../spend/index.js";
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
const summaries = new Map<string, StoredSummary>();
const episodeKey = "user:episode";

vi.mock("../../lib/anthropic.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../lib/anthropic.js")>()),
  anthropic: { messages: { create } },
}));
vi.mock("../spend/spend.repo.js", () => ({
  countDraftsLastDay: async (owner: string) =>
    jobs.filter((job) => job.userId === owner && job.draft).length,
  listJobsThisMonth: async () => structuredClone(jobs),
  listUserJobsLastDay: async (owner: string) => jobs.filter((job) => job.userId === owner),
  listUserJobsLast30Days: async (owner: string) => jobs.filter((job) => job.userId === owner),
  listUserQuestionsLast30Days: async () => [],
  listQuestionsThisMonth: async () => [],
  deleteUsageEstimate: vi.fn(),
  insertLostUsage: async (userId: string, tokens: { outputTokens: number; estimate?: true }) => {
    if (tokens.estimate) return;
    jobs.push(structuredClone({ userId, ...tokens }));
  },
}));
vi.mock("../findings/findings.repo.js", () => ({
  findVisit: async (id: string) => ({ visit: visits.find(({ reportId }) => reportId === id) }),
}));
vi.mock("./episodes.repo.js", () => ({
  findOwnedEpisode: async (owner: string, id: string) =>
    owner === "user" && id === "episode"
      ? {
          id,
          profileId: "profile",
          summary: structuredClone(summaries.get(`${owner}:${id}`)?.summary ?? null),
        }
      : undefined,
  listEpisodeReports: async () => visits.map(({ reportId }) => ({ id: reportId })),
  saveSummary: async (id: string, summary: Summary, owner: string, reportIds: string[]) => {
    const key = `${owner}:${id}`;
    const present = visits.filter(({ reportId }) => reportIds.includes(reportId));
    if (present.length !== reportIds.length) return;
    const writes = (summaries.get(key)?.writes ?? 0) + 1;
    summaries.set(key, structuredClone({ summary, owner, reportIds, writes }));
  },
}));

let visits: EpisodeVisit[];
const prose = "TSH moved from watch status to optimal status.";

beforeEach(() => {
  create.mockReset();
  summaries.clear();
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
