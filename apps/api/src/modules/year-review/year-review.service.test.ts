import { runEngine } from "@mediwise/engine";
import { expect, onTestFinished, test, vi } from "vitest";
import { AppError } from "../../common/errors.js";
import { env } from "../../config/env.js";
import { purgePendingSaves } from "../spend/index.js";
import { listSeries } from "../trends/index.js";
import type { saveIntro as saveIntroToRepo } from "./year-review.repo.js";
import {
  buildYearReview,
  currentYearReviewIntroHash,
  getYearReview,
  writeYearReviewIntro,
} from "./year-review.service.js";

const listMarkerRows = vi.hoisted(() => vi.fn().mockResolvedValue([]));
const { findProfileById, listDoneReports, findIntro, saveIntro, create } = vi.hoisted(() => ({
  findProfileById: vi.fn().mockResolvedValue({ id: "p" }),
  listDoneReports: vi.fn(),
  findIntro: vi.fn(),
  saveIntro: vi.fn(),
  create: vi.fn(),
}));
const { countDraftsLastDay, insertLostUsage } = vi.hoisted(() => ({
  countDraftsLastDay: vi.fn(async () => 0),
  insertLostUsage: vi.fn(),
}));

vi.mock("../profiles/profiles.repo.js", () => ({ findProfileById }));
vi.mock("../links/links.repo.js", () => ({ listProfileLinks: async () => [] }));
vi.mock("../trends/trends.repo.js", () => ({ listDoneReports, listMarkerRows }));
vi.mock("./year-review.repo.js", () => ({ findIntro, saveIntro }));
vi.mock("../spend/spend.repo.js", () => ({
  insertLostUsage,
  deleteUsageEstimate: vi.fn(),
  listUserJobsLast30Days: async () => [],
  listUserQuestionsLast30Days: async () => [],
  countDraftsLastDay,
  listJobsThisMonth: async () => [],
  listQuestionsThisMonth: async () => [],
}));
vi.mock("../../lib/anthropic.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../lib/anthropic.js")>()),
  anthropic: { messages: { create } },
}));

const first = { id: "a", collectedAt: "2025-01-01", labNames: [], score: 80 };

test("a profile deleted after the export snapshot has no intro hash", async () => {
  findProfileById.mockResolvedValueOnce(undefined);
  await expect(currentYearReviewIntroHash("owner", "p")).resolves.toBeNull();
});

test("the intro hash propagates other profile lookup errors", async () => {
  const error = new AppError(503, "We could not find this profile");
  findProfileById.mockRejectedValueOnce(error);
  await expect(currentYearReviewIntroHash("owner", "p")).rejects.toBe(error);
});

test("one visit has no intro hash", async () => {
  listDoneReports.mockResolvedValue([first]);
  expect(await currentYearReviewIntroHash("owner", "p")).toBeNull();
});

test("the intro hash follows review facts independently of stored text", async () => {
  const last = { ...first, id: "b", collectedAt: "2025-05-01" };
  listDoneReports.mockResolvedValue([first, last]);
  const hash = await currentYearReviewIntroHash("owner", "p");
  expect(hash).toMatch(/^[a-f0-9]{64}$/);
  const sentences = ["Two visits."];
  findIntro.mockResolvedValue({ hash, sentences });
  expect((await getYearReview("owner", "p")).intro).toEqual(sentences);
  expect(await currentYearReviewIntroHash("owner", "p")).toBe(hash);
  findIntro.mockResolvedValue({ hash, sentences: ["Two reports."] });
  expect(await currentYearReviewIntroHash("owner", "p")).toBe(hash);
  listDoneReports.mockResolvedValue([first, { ...last, score: 90 }]);
  expect((await getYearReview("owner", "p")).intro).toBeNull();
  const changed = await currentYearReviewIntroHash("owner", "p");
  expect(changed).toMatch(/^[a-f0-9]{64}$/);
  expect(changed).not.toBe(hash);
});

test("a study repeat outside its printed range preserves the review facts and cached intro", async () => {
  const last = { ...first, id: "b", collectedAt: "2025-05-01" };
  const optimal = {
    reportId: last.id,
    markerKey: "liver_length",
    unit: "cm",
    source: "study",
    value: 14,
    status: "optimal",
  };
  const outside = { ...optimal, value: 15.5, status: null, printedRange: "< 15 cm" };
  const reports = [first, last];
  listDoneReports.mockResolvedValueOnce(reports).mockResolvedValueOnce(reports);
  listMarkerRows.mockResolvedValueOnce([optimal]).mockResolvedValueOnce([optimal, outside]);
  const hash = await currentYearReviewIntroHash("owner", "p");
  const sentences = ["Two visits."];
  findIntro.mockResolvedValueOnce({ hash, sentences });

  expect(await getYearReview("owner", "p")).toMatchObject({
    measuredOnce: [{ markerKey: "liver_length", value: 14, status: "optimal" }],
    intro: sentences,
  });
});

test("the hard stop returns the engine intro without calling Claude or saving the intro", async () => {
  const previous = env.CLAUDE_HARD_STOP;
  onTestFinished(() => {
    env.CLAUDE_HARD_STOP = previous;
  });
  env.CLAUDE_HARD_STOP = true;
  findIntro.mockResolvedValue(null);
  listDoneReports.mockResolvedValue([first, { ...first, id: "b", collectedAt: "2025-05-01" }]);

  const review = await writeYearReviewIntro("owner", "p");

  expect(review.intro).toEqual([
    "This review covers 2 reports.",
    "Your score stayed at 80.",
    "No marker moved to a different status.",
  ]);
  expect(create).not.toHaveBeenCalled();
  expect(saveIntro).not.toHaveBeenCalled();
});

test("year review shows worsening from a flagged glucose with unknown status", async () => {
  listDoneReports.mockResolvedValueOnce([first, { ...first, id: "b", collectedAt: "2025-05-01" }]);
  const glucose = {
    markerKey: "glucose_fasting",
    unit: "mg/dL",
    calibratedLow: 70,
    calibratedHigh: 99,
  };
  listMarkerRows.mockResolvedValueOnce([
    { ...glucose, reportId: "a", value: 90, status: null },
    { ...glucose, reportId: "b", value: 130, status: "risk" },
  ]);
  const review = await getYearReview("owner", "p");
  expect(review.moved).toMatchObject([
    { direction: "worsened", from: { status: "unknown" }, to: { status: "risk" } },
  ]);
});

test("the review shows a reactive result after a withheld non-reactive result", async () => {
  listDoneReports.mockResolvedValueOnce([first, { ...first, id: "b", collectedAt: "2025-05-01" }]);
  const base = { markerKey: "hcv_antibody", value: null, unit: null };
  listMarkerRows.mockResolvedValueOnce([
    { ...base, reportId: "a", valueText: "Non-reactive", status: null },
    { ...base, reportId: "b", valueText: "Reactive", status: "risk" },
  ]);
  expect((await getYearReview("owner", "p")).moved).toMatchObject([
    {
      direction: "worsened",
      from: { value: "Non-reactive", status: "unknown" },
      to: { value: "Reactive", status: "risk" },
    },
  ]);
});

test("a later withheld negative cannot replace a positive on the same date", async () => {
  const last = { ...first, id: "b", collectedAt: "2025-05-01" };
  listDoneReports.mockResolvedValueOnce([first, last, { ...last, id: "c" }]);
  const base = { markerKey: "hbsag", value: null, unit: null };
  listMarkerRows.mockResolvedValueOnce([
    { ...base, reportId: "a", valueText: "Negative", status: null },
    { ...base, reportId: "b", valueText: "Positive", status: "risk" },
    { ...base, reportId: "c", valueText: "Negative", status: null },
  ]);
  expect((await getYearReview("owner", "p")).moved).toMatchObject([
    { direction: "worsened", to: { value: "Positive", status: "risk" } },
  ]);
});

test("a same-day negative keeps the withheld baseline for a later positive", async () => {
  listDoneReports.mockResolvedValueOnce([
    first,
    { ...first, id: "b" },
    { ...first, id: "c", collectedAt: "2025-05-01" },
  ]);
  const base = { markerKey: "hbsag", value: null, unit: null };
  listMarkerRows.mockResolvedValueOnce([
    { ...base, reportId: "a", valueText: "Negative", status: null },
    { ...base, reportId: "b", valueText: "Negative", status: "optimal" },
    { ...base, reportId: "c", valueText: "Positive", status: "risk" },
  ]);
  expect((await getYearReview("owner", "p")).moved).toMatchObject([
    { direction: "worsened", from: { status: "unknown" }, to: { status: "risk" } },
  ]);
});

test("a worsening text result appears only once even with a numeric reading", async () => {
  listDoneReports.mockResolvedValueOnce([
    first,
    { ...first, id: "b", collectedAt: "2025-03-01" },
    { ...first, id: "c", collectedAt: "2025-05-01" },
  ]);
  const base = { markerKey: "hbsag", value: null, unit: null };
  listMarkerRows.mockResolvedValueOnce([
    { ...base, reportId: "a", valueText: "Negative", status: null },
    { ...base, reportId: "b", value: 2, status: null },
    { ...base, reportId: "c", valueText: "Positive", status: "risk" },
  ]);
  expect(await getYearReview("owner", "p")).toMatchObject({
    moved: [{ markerKey: "hbsag", direction: "worsened" }],
    measuredOnce: [],
    stillAtRisk: [],
  });
});

test("year review compares the first and last values across the range", async () => {
  listDoneReports.mockResolvedValueOnce([
    first,
    { ...first, id: "b", collectedAt: "2025-04-01" },
    { ...first, id: "c", collectedAt: "2025-05-01" },
  ]);
  const calcium = {
    markerKey: "calcium",
    unit: "mg/dL",
    calibratedLow: 8.6,
    calibratedHigh: 10.2,
  };
  listMarkerRows.mockResolvedValueOnce([
    { ...calcium, reportId: "a", value: 14, status: "risk" },
    { ...calcium, reportId: "b", value: 6, status: "risk" },
    { ...calcium, reportId: "c", value: 8.5, status: "watch" },
  ]);
  expect((await getYearReview("owner", "p")).moved).toMatchObject([{ direction: "worsened" }]);
});

test("a withheld latest ratio gives no improvement in the year review", async () => {
  listDoneReports.mockResolvedValueOnce([first, { ...first, id: "b", collectedAt: "2025-05-01" }]);
  const ratio = { markerKey: "tg_hdl_ratio", unit: "ratio", calibratedHigh: 2 };
  listMarkerRows.mockResolvedValueOnce([
    { ...ratio, reportId: "a", value: 3, status: "risk" },
    { ...ratio, reportId: "b", value: 1.5, status: null },
  ]);
  expect((await getYearReview("owner", "p")).moved).toEqual([]);
});

test("year review keeps current risk visible after an unchecked printed reading", async () => {
  listDoneReports.mockResolvedValueOnce([first, { ...first, id: "b", collectedAt: "2025-05-01" }]);
  const hb = { markerKey: "hemoglobin", unit: "gm%", calibratedLow: null, calibratedHigh: null };
  listMarkerRows.mockResolvedValueOnce([
    { ...hb, reportId: "a", value: 1, status: null },
    { ...hb, reportId: "b", value: 5, status: "risk" },
  ]);
  expect(await getYearReview("owner", "p")).toMatchObject({
    moved: [],
    stillAtRisk: [{ markerKey: "hemoglobin", to: { value: 5, status: "risk" } }],
    measuredOnce: [],
  });
});

test("two lab-only ESR readings stay stable and count twice when sex is unset", async () => {
  const reports = [first, { ...first, id: "b", collectedAt: "2025-05-01" }];
  const rows = reports.map(({ id }, index) => {
    const result = runEngine({
      profile: { ageYears: 35, sex: "other", ancestry: "unknown" },
      values: [
        {
          rawName: "ESR",
          unit: "mm/h",
          value: index === 0 ? 10 : 5,
          labLow: 0,
          labHigh: 15,
          flag: index === 0 ? undefined : "low",
        },
      ],
    }).markers[0]!;
    expect(result).toMatchObject({
      status: "unknown",
      calibrated: { optimalLow: 0, optimalHigh: 15, source: "lab" },
    });
    return {
      reportId: id,
      markerKey: result.markerKey,
      unit: result.unit,
      value: result.value,
      status: null,
      calibratedLow: result.calibrated?.optimalLow,
      calibratedHigh: result.calibrated?.optimalHigh,
    };
  });
  listDoneReports.mockResolvedValueOnce(reports).mockResolvedValueOnce(reports);
  listMarkerRows.mockResolvedValueOnce(rows).mockResolvedValueOnce(rows);
  expect((await listSeries("owner", "p")).series).toMatchObject([
    { direction: "stable", points: [{ value: 10 }, { value: 5 }] },
  ]);
  expect(await getYearReview("owner", "p")).toMatchObject({
    moved: [],
    stillAtRisk: [],
    measuredOnce: [],
  });
});

test.each([
  [14, 5.5, "risk", "worsened"],
  [14, 15, "risk", "worsened"],
  [14, 14, "risk", "same"],
  [14, 13, "risk", "same"],
  [10.3, 10.6, "watch", "worsened"],
] as const)("calcium %s to %s within %s is %s", async (from, to, status, change) => {
  listDoneReports.mockResolvedValueOnce([first, { ...first, id: "b", collectedAt: "2025-05-01" }]);
  const calcium = {
    markerKey: "calcium",
    unit: "mg/dL",
    calibratedLow: 8.6,
    calibratedHigh: 10.2,
    status,
  };
  listMarkerRows.mockResolvedValueOnce([
    { ...calcium, reportId: "a", value: from },
    { ...calcium, reportId: "b", value: to },
  ]);
  const review = await getYearReview("owner", "p");
  if (status === "risk") {
    expect(review.moved).toEqual([]);
    expect(review.stillAtRisk).toMatchObject([{ markerKey: "calcium" }]);
    expect(review.stillAtRisk[0]?.direction).toBe(change === "same" ? undefined : change);
  } else {
    expect(review.moved).toMatchObject([{ markerKey: "calcium", direction: change }]);
    expect(review.stillAtRisk).toEqual([]);
  }
});

test.each([
  [11, 15, 14, "risk", "improving"],
  [10.5, 10.3, 10.4, "watch", "worsening"],
] as const)(
  "the review compares %s through %s to %s within %s while Trends reads %s for the last pair",
  async (start, middle, end, status, direction) => {
    const reports = [
      first,
      { ...first, id: "b", collectedAt: "2025-04-01" },
      { ...first, id: "c", collectedAt: "2025-05-01" },
    ];
    listDoneReports.mockResolvedValueOnce(reports);
    listMarkerRows.mockResolvedValueOnce(
      [start, middle, end].map((value, index) => ({
        reportId: reports[index]!.id,
        markerKey: "calcium",
        unit: "mg/dL",
        calibratedLow: 8.6,
        calibratedHigh: 10.2,
        value,
        status,
      })),
    );
    const loaded = await listSeries("owner", "p");
    expect(loaded.series).toMatchObject([{ direction }]);
    const review = buildYearReview(loaded.reports, loaded.series)!;
    expect(review.moved).toEqual([]);
    if (status === "risk") {
      expect(review.stillAtRisk).toMatchObject([
        { direction: "worsened", from: { value: start }, to: { value: end } },
      ]);
    } else {
      expect(review.stillAtRisk).toEqual([]);
    }
  },
);

test("the review keeps annual endpoints and dates a recent rise within risk", async () => {
  const previous = env.CLAUDE_HARD_STOP;
  onTestFinished(() => {
    env.CLAUDE_HARD_STOP = previous;
  });
  env.CLAUDE_HARD_STOP = true;
  findIntro.mockResolvedValue(null);
  const reports = (middle: string) => [
    first,
    { ...first, id: "b", collectedAt: middle },
    { ...first, id: "c", collectedAt: "2025-05-01" },
  ];
  listDoneReports.mockResolvedValue(reports("2025-04-01"));
  const calcium = { markerKey: "calcium", unit: "mg/dL", calibratedLow: 8.6, calibratedHigh: 10.2 };
  listMarkerRows.mockResolvedValue([
    { ...calcium, reportId: "a", value: 15, status: "risk" },
    { ...calcium, reportId: "b", value: 12, status: "risk" },
    { ...calcium, reportId: "c", value: 14, status: "risk" },
  ]);
  expect(await getYearReview("owner", "p")).toMatchObject({
    moved: [],
    stillAtRisk: [
      {
        direction: "worsened",
        from: { value: 15, date: "2025-01-01" },
        recentFrom: { value: 12, date: "2025-04-01" },
        to: { value: 14, date: "2025-05-01" },
      },
    ],
  });
  const review = await writeYearReviewIntro("owner", "p");
  expect(review.intro).toContain("Calcium got worse from 2025-04-01 to 2025-05-01.");
  expect(review.intro).toContain("1 marker kept risk status.");
  expect(review.intro).not.toContain("1 marker got worse.");
  expect(review.intro).not.toContain("No marker moved to a different status.");
  const hash = await currentYearReviewIntroHash("owner", "p");
  listDoneReports.mockResolvedValue(reports("2025-03-01"));
  expect(await currentYearReviewIntroHash("owner", "p")).not.toBe(hash);
});

test.each([
  ["tsh", "µIU/mL", 0.05, 18, 0.45, null, "worsened"],
  ["tsh", "µIU/mL", 18, 0.09, null, 4.12, "worsened"],
  ["ferritin", "ng/mL", 8, 520, 15, null, "worsened"],
  ["calcium", "mg/dL", 14, 9.5, 8.6, 10.2, "improved"],
  ["ldl_cholesterol", "mg/dL", 190, 80, null, 99, "improved"],
  ["vitamin_d", "ng/mL", 12, 45, 30, 100, "improved"],
] as const)(
  "%s in %s from %s to %s checks the direction before reporting recovery",
  async (markerKey, unit, from, to, calibratedLow, calibratedHigh, direction) => {
    const row = { markerKey, unit, calibratedLow, calibratedHigh };
    listDoneReports.mockResolvedValueOnce([
      first,
      { ...first, id: "b", collectedAt: "2025-05-01" },
    ]);
    listMarkerRows.mockResolvedValueOnce([
      { ...row, reportId: "a", value: from, status: "risk" },
      { ...row, reportId: "b", value: to, status: "optimal" },
    ]);
    expect((await getYearReview("owner", "p")).moved).toMatchObject([{ markerKey, direction }]);
  },
);

test("the engine intro counts worsening LDL and keeps its risk status", async () => {
  const previous = env.CLAUDE_HARD_STOP;
  onTestFinished(() => {
    env.CLAUDE_HARD_STOP = previous;
  });
  env.CLAUDE_HARD_STOP = true;
  findIntro.mockResolvedValue(null);
  listDoneReports.mockResolvedValue([first, { ...first, id: "b", collectedAt: "2025-05-01" }]);
  const ldl = { markerKey: "ldl_cholesterol", unit: "mg/dL", status: "risk", calibratedHigh: 99 };
  listMarkerRows.mockResolvedValue([
    { ...ldl, reportId: "a", value: 190 },
    { ...ldl, reportId: "b", value: 191 },
  ]);
  const review = await writeYearReviewIntro("owner", "p");
  expect(review.intro).toContain("1 marker got worse.");
  expect(review.intro).toContain("1 marker kept risk status.");
  expect(review.intro).not.toContain("No marker moved to a different status.");
});

test.each([
  { outcome: "a successful save", calls: 1, saves: 1 },
  { outcome: "rejected text", calls: 2, saves: 1 },
  { outcome: "failed generation", calls: 1, saves: 0 },
  { outcome: "the draft limit", calls: 0, saves: 0 },
  { outcome: "a failed save", calls: 1, saves: 1 },
  { outcome: "a refused save", calls: 1, saves: 1 },
])("the intro excludes a report deleted during $outcome", async ({ outcome, calls, saves }) => {
  purgePendingSaves("owner");
  onTestFinished(() => purgePendingSaves("owner"));
  vi.mocked(countDraftsLastDay).mockReset();
  vi.mocked(insertLostUsage).mockReset();
  saveIntro.mockReset();
  create.mockReset();
  listDoneReports.mockReset();
  listMarkerRows.mockReset();
  findIntro.mockReset();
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
  const removed = { ...first, id: "deleted", collectedAt: "2025-03-12", labNames: ["Test lab"] };
  const last = { ...first, id: "last", collectedAt: "2025-05-01" };
  const reports = [first, removed, last];
  listDoneReports.mockImplementation(async () => reports);
  listMarkerRows.mockResolvedValue([
    { markerKey: "ferritin", reportId: removed.id, value: 987.65, unit: "ng/mL", status: "risk" },
  ]);
  const prose = "Ferritin was measured once.";
  const usage = { input_tokens: 1200, output_tokens: 90 };
  const generated = {
    content: [
      {
        type: "tool_use",
        name: "write_intro",
        input: { sentences: [{ text: prose, citedKeys: ["ferritin"] }] },
      },
    ],
    stop_reason: "tool_use",
    usage,
  };
  let saved: Parameters<typeof saveIntroToRepo>[1] | null = null;
  findIntro.mockImplementation(async () => saved);
  saveIntro.mockImplementation(async (...args: Parameters<typeof saveIntroToRepo>) => {
    const [, intro, , reportIds] = args;
    if (outcome === "a failed save") throw new Error("Save failed");
    if (reportIds.every((id) => reports.some((report) => report.id === id))) saved = intro;
  });
  if (outcome === "a successful save") {
    create.mockResolvedValue(generated);
    vi.mocked(insertLostUsage).mockImplementationOnce(pause);
  } else if (outcome === "the draft limit") {
    vi.mocked(countDraftsLastDay).mockImplementationOnce(async () => {
      await pause();
      return 20;
    });
  } else {
    create.mockImplementation(async () => {
      await pause();
      if (outcome === "rejected text") return { content: [], stop_reason: "end_turn", usage };
      if (outcome === "failed generation") return { content: [], stop_reason: "max_tokens", usage };
      return generated;
    });
  }

  const pending = writeYearReviewIntro("owner", "p");
  await paused;
  const savedBeforeDeletion = saved;
  reports.splice(1, 1);
  saved = null;
  purgePendingSaves(removed.id, "reports:p");
  listMarkerRows.mockResolvedValue([]);
  const currentText = ["The two remaining reports have the same score."];
  if (outcome === "a successful save") {
    const hash = await currentYearReviewIntroHash("owner", "p");
    saved = { hash: hash ?? "", sentences: currentText };
  }
  resume();
  const review = await pending;

  expect(savedBeforeDeletion).toEqual(
    outcome === "a successful save" ? { hash: expect.any(String), sentences: [prose] } : null,
  );
  expect(saved).toEqual(
    outcome === "a successful save" ? { hash: expect.any(String), sentences: currentText } : null,
  );
  const fallback = [
    "This review covers 2 reports.",
    "Your score stayed at 80.",
    "No marker moved to a different status.",
  ];
  expect(review).toEqual({
    ...(await getYearReview("owner", "p")),
    intro: outcome === "a successful save" ? currentText : fallback,
  });
  const body = JSON.stringify(review);
  for (const text of [removed.collectedAt, "Ferritin", "987.65", prose]) {
    expect(body).not.toContain(text);
  }
  expect(create).toHaveBeenCalledTimes(calls);
  expect(saveIntro).toHaveBeenCalledTimes(saves);
  expect(insertLostUsage).toHaveBeenCalledTimes(calls ? 1 : 0);
  if (calls) {
    expect(insertLostUsage).toHaveBeenCalledWith(
      "owner",
      expect.objectContaining({ outputTokens: 90 * calls, draft: true }),
      undefined,
    );
  }
});

test.each(["the last usable pair is removed", "the reload fails"])(
  "the intro returns the usual error when %s after generation",
  async (outcome) => {
    const error = new Error("Read failed");
    findIntro.mockResolvedValue(null);
    listDoneReports.mockResolvedValue([first, { ...first, id: "b", collectedAt: "2025-05-01" }]);
    vi.mocked(insertLostUsage).mockReset();
    create.mockReset().mockImplementation(() => {
      if (outcome === "the reload fails") listDoneReports.mockRejectedValueOnce(error);
      else listDoneReports.mockResolvedValue([first]);
      return {
        content: [],
        stop_reason: "max_tokens",
        usage: { input_tokens: 1200, output_tokens: 90 },
      };
    });

    const pending = writeYearReviewIntro("owner", "p");
    if (outcome === "the reload fails") {
      await expect(pending).rejects.toBe(error);
    } else {
      await expect(pending).rejects.toMatchObject({ status: 404 });
    }
    expect(create).toHaveBeenCalledOnce();
    expect(insertLostUsage).toHaveBeenCalledOnce();
  },
);

test.each(["in-window", "older"])("year review lists conflicts with %s points", async (age) => {
  const older = { ...first, id: "old", collectedAt: "2023-01-01" };
  const numeric =
    age === "older" ? { ...first, id: "old-number", collectedAt: "2023-02-01" } : first;
  const last = { ...first, id: "b", collectedAt: "2025-05-01" };
  const middle = { ...first, id: "middle", collectedAt: "2025-03-01" };
  const reportRows =
    age === "older" ? [older, numeric, first, middle, last] : [older, first, middle, last];
  const hbsag = { markerKey: "hbsag", unit: null, labName: "Lab A" };
  const glucose = {
    markerKey: "glucose_fasting",
    unit: "mg/dL",
    calibratedLow: 70,
    calibratedHigh: 99,
  };
  const baseline = [
    { ...hbsag, reportId: numeric.id, value: 2, status: null },
    { ...glucose, reportId: first.id, value: 90, status: "optimal" },
    { ...glucose, reportId: last.id, value: 160, status: "risk" },
  ];
  const negative = { ...hbsag, value: null, valueText: "Negative", status: "optimal" };
  const positive = {
    ...hbsag,
    value: null,
    valueText: "Positive",
    status: "risk",
    labName: "Lab B",
  };
  const rows = [
    ...baseline,
    { ...negative, reportId: older.id },
    { ...positive, reportId: older.id },
    { ...negative, reportId: last.id },
    { ...positive, reportId: last.id },
    { ...negative, reportId: middle.id },
    { ...positive, reportId: middle.id },
  ];
  listDoneReports
    .mockResolvedValueOnce(reportRows)
    .mockResolvedValueOnce(reportRows)
    .mockResolvedValueOnce(reportRows)
    .mockResolvedValueOnce(reportRows);
  listMarkerRows
    .mockResolvedValueOnce(baseline)
    .mockResolvedValueOnce(baseline)
    .mockResolvedValueOnce(rows)
    .mockResolvedValueOnce(rows);
  findIntro.mockResolvedValueOnce(null);

  const base = await getYearReview("owner", "p");
  const hash = await currentYearReviewIntroHash("owner", "p");
  const { conflicts, ...legacy } = await getYearReview("owner", "p");
  expect(legacy).toEqual(base);
  if (age === "older") {
    expect(legacy.measuredOnce).toEqual([]);
  } else {
    expect(legacy.measuredOnce).toMatchObject([
      { markerKey: "hbsag", value: 2, status: "unknown", date: first.collectedAt },
    ]);
  }
  expect(legacy.moved).toMatchObject([{ markerKey: glucose.markerKey, direction: "worsened" }]);
  expect(conflicts).toMatchObject([
    {
      markerKey: "hbsag",
      days: [
        {
          date: middle.collectedAt,
          readings: [],
          textReadings: [
            { reportId: middle.id, valueText: "Negative", status: "optimal", labName: "Lab A" },
            { reportId: middle.id, valueText: "Positive", status: "risk", labName: "Lab B" },
          ],
        },
        {
          date: last.collectedAt,
          readings: [],
          textReadings: [
            { reportId: last.id, valueText: "Negative", status: "optimal", labName: "Lab A" },
            { reportId: last.id, valueText: "Positive", status: "risk", labName: "Lab B" },
          ],
        },
      ],
    },
  ]);
  expect(await currentYearReviewIntroHash("owner", "p")).toBe(hash);
});
