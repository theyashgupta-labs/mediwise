import { beforeEach, expect, test, vi } from "vitest";
import { deleteMe, exportMe } from "./me.service.js";

const edge = vi.hoisted(() => ({
  list: vi.fn(),
  snapshot: vi.fn(),
  loadSequences: vi.fn(),
  summaryHash: vi.fn(),
  introHash: vi.fn(),
  current: vi.fn(),
  sign: vi.fn(),
  order: [] as string[],
  queued: ["earlier"],
  files: Array.from({ length: 1001 }, (_, i) => String(i)),
  remove: vi.fn(),
  deleteUser: vi.fn(),
}));

vi.mock("../links/index.js", () => ({ loadSequences: edge.loadSequences }));
vi.mock("../episodes/index.js", () => ({ currentEpisodeSummaryHash: edge.summaryHash }));
vi.mock("../year-review/index.js", () => ({ currentYearReviewIntroHash: edge.introHash }));

vi.mock("./me.repo.js", () => ({
  exportByOwner: edge.snapshot,
  listFilePathsByOwner: edge.current,
  deleteAllByOwner: async () => {
    edge.order.push("rows");
    edge.queued.push(...edge.files);
  },
}));

vi.mock("../../lib/supabase.js", () => ({
  supabase: {
    auth: { admin: { deleteUser: edge.deleteUser } },
  },
}));

vi.mock("../../lib/storage.js", () => ({
  remove: edge.remove,
  createSignedDownloadUrls: edge.sign,
}));

vi.mock("../storage-deletions/storage-deletions.repo.js", () => ({
  listRemovablePaths: edge.list,
  finishDeletions: async () => {},
}));

beforeEach(() => {
  edge.order.length = 0;
  edge.queued = ["earlier"];
  edge.remove.mockReset();
  edge.deleteUser.mockReset().mockImplementation(async () => {
    edge.order.push("auth");
    return { error: null };
  });
  edge.summaryHash.mockReset();
  edge.introHash.mockReset();
  edge.snapshot.mockResolvedValue({ data: { profiles: [], episodes: [] }, files: [original] });
  edge.current.mockReset();
  edge.sign
    .mockReset()
    .mockImplementation(async (files: { path: string }[]) =>
      files.map((file) => ({ ...file, url: `https://signed.example/${file.path}` })),
    );
  edge.list.mockImplementation(async (after?: string) =>
    edge.queued.slice(after ? edge.queued.indexOf(after) + 1 : 0).slice(0, 1000),
  );
});

test("the export keeps only snapshot text whose hash still matches the row's facts", async () => {
  const current = { hash: "now", sentences: ["Two visits."] };
  const stale = { hash: "before", sentences: ["One visit."] };
  const rejected = { hash: "now", sentences: null };
  edge.snapshot.mockResolvedValue({
    data: {
      profiles: [
        { id: "p1", yearReviewIntro: stale },
        { id: "p2", yearReviewIntro: current },
        { id: "p3", yearReviewIntro: current },
        { id: "p4", yearReviewIntro: rejected },
        { id: "p5", yearReviewIntro: null },
      ],
      episodes: [
        { id: "e1", summary: current },
        { id: "e2", summary: stale },
        { id: "e3", summary: null },
        { id: "e4", summary: rejected },
      ],
    },
  });
  edge.introHash.mockImplementation(async (_owner: string, id: string) =>
    id === "p3" ? null : "now",
  );
  edge.summaryHash.mockResolvedValue("now");

  const result = await exportMe("owner");
  expect(result.profiles).toEqual([
    { id: "p1", yearReviewIntro: null },
    { id: "p2", yearReviewIntro: current },
    { id: "p3", yearReviewIntro: null },
    { id: "p4", yearReviewIntro: null },
    { id: "p5", yearReviewIntro: null },
  ]);
  expect(result.episodes).toEqual([
    { id: "e1", summary: current },
    { id: "e2", summary: null },
    { id: "e3", summary: null },
    { id: "e4", summary: null },
  ]);
  expect(edge.introHash.mock.calls).toEqual([
    ["owner", "p1"],
    ["owner", "p2"],
    ["owner", "p3"],
  ]);
  expect(edge.summaryHash.mock.calls).toEqual([
    ["owner", "e1"],
    ["owner", "e2"],
  ]);
});

test("the export rebuilds each next step and keeps the marker and dated report", async () => {
  const report = { id: "r1", collectedAt: "2025-08-04", status: "pending" };
  const followUps = ["hba1c", "retired_key", null, "anti_hbs"].map((markerKey, index) => ({
    id: `u${index}`,
    reportId: report.id,
    kind: "retest",
    markerKey,
    title: index === 3 ? "Ask your doctor about a hepatitis B booster dose" : "Retest",
    why: "Check this result.",
    rank: index + 1,
    nextAction: "Aspirin 75 mg.",
  }));
  followUps.push(
    {
      ...followUps[0]!,
      id: "u4",
      rank: 5,
      markerKey: "hbsag",
      title: "Old title",
      why: "HBsAg is reactive. This result can mean that the hepatitis B virus is in your blood now.",
    },
    { ...followUps[0]!, id: "u5", rank: 6, markerKey: "hcv_antibody", title: "Old title" },
  );
  edge.snapshot.mockResolvedValue({
    data: { profiles: [], episodes: [], reports: [report], followUps },
  });

  const result = await exportMe("owner");
  const steps = [
    "Book a retest in 8 to 12 weeks. Take both reports to your doctor.",
    "Ask your doctor to read the full report.",
    "Ask your doctor to read the full report.",
    "Ask your doctor about a booster dose.",
    "Ask your doctor about a confirmatory test. Do not start treatment before your doctor confirms the result.",
    "Ask your doctor to read the full report.",
  ];
  expect(result.followUps).toEqual(followUps.map((row, i) => ({ ...row, nextAction: steps[i] })));
  expect(result.reports).toMatchObject([{ id: "r1", collectedAt: "2025-08-04" }]);
  expect(followUps.every((row) => row.nextAction === "Aspirin 75 mg.")).toBe(true);
});

test("an empty export needs no text checks", async () => {
  expect(await exportMe("owner")).toMatchObject({ profiles: [], episodes: [] });
  expect(edge.summaryHash).not.toHaveBeenCalled();
  expect(edge.introHash).not.toHaveBeenCalled();
});

test("a failed sequence read stops the export even when a done report has no findings", async () => {
  const report = { id: "r1", profileId: "p1", status: "done", verdict: null };
  const finding = { reportId: report.id, kind: "risk", title: "Old title", body: "Old body" };
  const failure = new Error("Sequence read failed");
  for (const findings of [[finding], []]) {
    edge.snapshot.mockResolvedValueOnce({
      data: { profiles: [], episodes: [], reports: [report], findings },
    });
    edge.loadSequences.mockRejectedValueOnce(failure);
    await expect(exportMe("owner")).rejects.toBe(failure);
  }
});

test("a missing sequence asks the user to retry the export", async () => {
  const report = { id: "r1", profileId: "p1", status: "done", verdict: null };
  edge.snapshot.mockResolvedValueOnce({
    data: { profiles: [], episodes: [], reports: [report], findings: [] },
  });
  edge.loadSequences.mockResolvedValueOnce(new Map());
  await expect(exportMe("owner")).rejects.toMatchObject({
    status: 409,
    message: "The report changed. Try again.",
  });
});

const original = {
  id: "f1",
  reportId: "r1",
  name: "report.pdf",
  path: "old.pdf",
  skipReason: null,
};
const trimmed = { ...original, path: "trimmed.pdf" };
const download = { reportId: "r1", name: "report.pdf", url: "https://signed.example/trimmed.pdf" };

test("the export includes the trimmed PDF when storage can no longer sign the original", async () => {
  edge.sign.mockResolvedValueOnce([]);
  edge.current.mockResolvedValue([trimmed]);
  expect((await exportMe("owner", true)).files).toEqual([download]);
});

test("the export replaces a signed original when the trim finishes during signing", async () => {
  edge.current.mockResolvedValue([trimmed]);
  expect((await exportMe("owner", true)).files).toEqual([download]);
});

test("the export never signs a file marked as duplicate in the first snapshot", async () => {
  const duplicate = { ...original, skipReason: "duplicate" };
  edge.snapshot.mockResolvedValue({ data: { profiles: [], episodes: [] }, files: [duplicate] });
  edge.current.mockResolvedValue([duplicate]);
  expect((await exportMe("owner", true)).files).toEqual([]);
  expect(edge.sign).not.toHaveBeenCalled();
});

test("the export discards the link for a file marked as duplicate during signing", async () => {
  edge.current.mockResolvedValue([{ ...original, skipReason: "duplicate" }]);
  expect((await exportMe("owner", true)).files).toEqual([]);
});

test("the export omits a file marked as identity during signing", async () => {
  edge.current.mockResolvedValue([{ ...original, skipReason: "identity" }]);
  expect((await exportMe("owner", true)).files).toEqual([]);
});

test("the export signs unchanged paths once and omits a missing object", async () => {
  const missing = { ...original, id: "f2", path: "missing.pdf" };
  edge.snapshot.mockResolvedValue({
    data: { profiles: [], episodes: [] },
    files: [trimmed, missing],
  });
  edge.current.mockResolvedValue([trimmed, missing]);
  edge.sign.mockResolvedValueOnce([{ ...trimmed, ...download }]);
  expect((await exportMe("owner", true)).files).toEqual([download]);
  expect(edge.sign).toHaveBeenCalledTimes(1);
});

test("the export excludes a later upload to the same report when retrying a trim", async () => {
  edge.current.mockResolvedValue([{ ...original, id: "f2", path: "later.pdf" }, trimmed]);
  expect((await exportMe("owner", true)).files).toEqual([download]);
});

test("the export rechecks every file when another trim finishes during a retry", async () => {
  const second = { ...original, id: "f2", path: "second.pdf" };
  edge.snapshot.mockResolvedValue({
    data: { profiles: [], episodes: [] },
    files: [original, second],
  });
  edge.current
    .mockResolvedValueOnce([trimmed, second])
    .mockResolvedValue([{ ...trimmed, path: "final.pdf" }]);
  expect((await exportMe("owner", true)).files).toEqual([
    { ...download, url: "https://signed.example/final.pdf" },
  ]);
});

test("account deletion still deletes the auth user when the queue cannot be read", async () => {
  edge.list.mockRejectedValueOnce(new Error("offline"));
  await deleteMe("owner");
  expect(edge.order).toEqual(["rows", "auth"]);
});

test("account deletion commits rows and revokes sign-in before file cleanup", async () => {
  edge.remove.mockImplementation(async (paths: string[]) => {
    edge.order.push(String(paths.length));
    if (paths.includes("earlier")) throw new Error("offline");
  });
  await deleteMe("owner");
  expect(edge.order).toEqual(["rows", "auth", "1000", "1000", "2"]);
  const paths = ["earlier", ...edge.files];
  expect(edge.remove.mock.calls.flat(2)).toEqual([...paths.slice(0, 1000), ...paths]);
});

test("deleting an account revokes sign-in even when storage never responds", async () => {
  vi.useFakeTimers();
  try {
    edge.queued = [];
    edge.remove.mockReturnValue(new Promise<void>(() => {}));
    let failure: unknown;
    void deleteMe("owner").catch((error: unknown) => {
      failure = error;
    });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(failure).toBeUndefined();
    expect(edge.order).toEqual(["rows", "auth"]);
    expect(edge.remove).toHaveBeenCalledWith(edge.files.slice(0, 1000));
    expect(edge.deleteUser).toHaveBeenCalledWith("owner");
  } finally {
    vi.useRealTimers();
  }
});

test("account deletion drains storage before reporting a sign-in failure", async () => {
  edge.deleteUser.mockRejectedValueOnce(new Error("offline"));
  await expect(deleteMe("owner")).rejects.toMatchObject({ status: 502 });
  expect(edge.remove.mock.calls.flat(2)).toEqual(["earlier", ...edge.files]);
});
