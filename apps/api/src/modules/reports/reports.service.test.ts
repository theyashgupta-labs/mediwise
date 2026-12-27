import { policyVersion, reportStatuses } from "@mediwise/shared";
import { beforeEach, expect, onTestFinished, test, vi } from "vitest";
import markerRepeat from "../../../../../packages/engine/fixtures/repeat-study.json" with { type: "json" };
import { pdfTrimFailureMessage, uncheckedFilesMessage } from "../../common/problem-copy.js";
import { env } from "../../config/env.js";
import { jobQueued } from "../../lib/job-wake.js";
import * as storage from "../../lib/storage.js";
import { assertCanRetryReport } from "../credits/index.js";
import { atClaudeFailureLimit, pendingSave, recordClaudeFailure } from "../spend/index.js";
import * as repo from "./reports.repo.js";
import {
  createReport,
  deleteReport,
  getReportDetail,
  isUnfinished,
  markReportUploaded,
  retryReport,
  translateReport,
} from "./reports.service.js";

const edge = vi.hoisted(() => {
  type Translations = { hi: { status: string; text: Record<string, string> } };
  const translations = new Map<string, Translations>();
  const queued = new Set<string>();
  const drop = async () => {
    queued.add("file");
    return { deletedCount: 1 };
  };
  return {
    queued,
    listRemovablePaths: vi.fn(async (after?: string, prefix = "") =>
      after ? [] : [...queued].filter((path) => path.startsWith(prefix)),
    ),
    drop,
    remove: vi.fn(),
    create: vi.fn(),
    translations,
    saveTranslation: vi.fn(async (id: string, value: Translations) => {
      translations.set(id, value);
      return true;
    }),
    insertLostUsage: vi.fn(),
    jobs: [] as { outputTokens: number }[],
    findReportById: vi.fn(async () => ({ status: "draft" })),
    listReportFiles: vi.fn(async () => [
      { storagePath: "owner/id/0.pdf", size: 1, mime: "application/pdf" },
    ]),
  };
});

const oldFinding = Object.freeze({
  kind: "link",
  severity: "watch",
  title: "Fatty liver on the scan",
  body: "Read the results.",
  citedKeys: ["alt"],
  citedStudyIds: ["study-1"],
});
const oldQuestion = "My scan shows a fatty liver. Which tests should I repeat, and when?";
const study = {
  id: "study-2",
  kind: "ultrasound",
  impressionText: "A 6 mm nodule.",
  measurements: [],
  pageIndex: 0,
};
const settledAlert = {
  kind: "study_alert",
  severity: "risk",
  title: `Your ultrasound report says: "${study.impressionText}"`,
  body: "Settled by the report of 8 Jan 2025.",
  citedKeys: [],
  citedStudyIds: [study.id],
};
const settledRisk = {
  kind: "risk",
  severity: "risk",
  title: "TSH",
  body: "Settled by the report of 8 Jan 2025.",
  citedKeys: ["tsh"],
  citedStudyIds: [],
};
const sixQuestions = ["One?", "Two?", "Three?", "Four?", "Five?", "Six?"];
const title = "Scan report mentions a fatty liver";
const body =
  "Read the results. The scan report mentions a fatty liver. Read the scan report to see what it says.";
const question =
  "My scan report mentions a fatty liver. What does it say, and do I need more tests?";
const hindi = {
  [title]: "स्कैन रिपोर्ट में फैटी लिवर का ज़िक्र है।",
  [body]: "नतीजे पढ़ें। स्कैन रिपोर्ट में फैटी लिवर का ज़िक्र है। रिपोर्ट पढ़ें।",
  [question]: "मेरी स्कैन रिपोर्ट में फैटी लिवर का ज़िक्र है। क्या मुझे और टेस्ट कराने हैं?",
};

vi.mock("../../lib/anthropic.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../lib/anthropic.js")>()),
  anthropic: { messages: { create: edge.create } },
}));

vi.mock("../findings/findings.repo.js", () => ({
  listFindings: async (id: string) => {
    if (id === "risk") return [settledRisk];
    return id === "reopened" ? [settledAlert] : [oldFinding];
  },
  findVisits: async () => new Map(),
}));

vi.mock("../links/links.repo.js", () => ({
  listLinks: async () => [],
  listReportsAfter: async () => [],
  listVisitDates: async () => [],
}));

vi.mock("./reports.repo.js", () => ({
  findDetailById: vi.fn(async (_owner: string, id: string) => ({
    report: { id, ...(await edge.findReportById()) },
    hasStorageDeletions: edge.queued.size > 0,
    date: "2025-01-01",
    insights: () => ({
      doctorQuestions: id === "risk" ? sixQuestions : id === "reopened" ? [] : [oldQuestion],
      translations: edge.translations.get(id),
    }),
  })),
  findReportById: async () => ({ profileId: "profile", ...(await edge.findReportById()) }),
  listReportFiles: edge.listReportFiles,
  listStudies: async (id: string) => (id === "reopened" ? [study] : []),
  listReportMarkers: async (id: string) => (id === "risk" ? markerRepeat.earlier.markers : []),
  listFollowUps: async () => [],
  findReportInsights: async (id: string) => ({
    doctorQuestions: [oldQuestion],
    translations: edge.translations.get(id),
  }),
  translationStamp: vi.fn(async () => "stamp"),
  saveTranslation: edge.saveTranslation,
  queueDraftReport: vi.fn(),
  requeueFailedReport: vi.fn(),
  deleteReport: edge.drop,
  deleteDraftsCreatedBefore: edge.drop,
  insertDraftReport: async () => {},
}));

vi.mock("../profiles/profiles.repo.js", () => ({
  findProfileById: async () => ({ id: "profile" }),
}));

vi.mock("../consents/consents.repo.js", () => ({
  listConsentsByUser: async () => [{ kind: "health_data", policyVersion, withdrawnAt: null }],
}));

vi.mock("../spend/spend.repo.js", () => ({
  insertLostUsage: edge.insertLostUsage,
  listJobsThisMonth: async () => [...edge.jobs],
  listQuestionsThisMonth: async () => [],
}));

vi.mock("../storage-deletions/storage-deletions.repo.js", () => ({
  listRemovablePaths: edge.listRemovablePaths,
  finishDeletions: async () => {},
}));

vi.mock("../../lib/storage.js", () => ({
  readFileHeader: vi.fn(async () => Buffer.from("%PDF-")),
  remove: edge.remove,
  list: async () => [{ name: "0.pdf", metadata: { size: 1 } }],
  createSignedUploadUrl: async () => ({ signedUrl: "https://storage/upload" }),
}));

beforeEach(() => {
  edge.queued.clear();
  edge.remove.mockReset();
  edge.listRemovablePaths.mockClear();
  vi.mocked(storage.readFileHeader).mockClear();
  edge.findReportById.mockReset();
  vi.mocked(repo.requeueFailedReport).mockClear();
  vi.mocked(repo.queueDraftReport).mockClear();
  edge.translations.clear();
  edge.translations.set("translated", { hi: { status: "done", text: hindi } });
});

function watchQueue() {
  const wake = vi.fn();
  const commit = vi.fn();
  jobQueued.on("queued", wake);
  onTestFinished(() => {
    jobQueued.off("queued", wake);
  });
  return { wake, commit };
}

test.each(["user", "operator"] as const)("%s retries wake after commit", async (source) => {
  const { wake, commit } = watchQueue();
  edge.findReportById
    .mockResolvedValueOnce({ status: "failed" })
    .mockResolvedValueOnce({ status: "queued" });
  vi.mocked(repo.requeueFailedReport).mockImplementationOnce(async () => {
    await Promise.resolve();
    commit();
  });
  await retryReport("owner", "id", "en", source);
  expect(wake).toHaveBeenCalledTimes(1);
  expect(commit).toHaveBeenCalledBefore(wake);
});

test.each(["user", "operator"] as const)("a deleted original blocks a %s retry", async (source) => {
  edge.findReportById.mockResolvedValueOnce({ status: "failed" });
  const file = {
    storagePath: "owner/id/0.pdf",
    mime: "application/pdf",
    size: 1,
    skipReason: "identity",
    pageClasses: null,
  };
  edge.listReportFiles.mockResolvedValueOnce([file]);
  await expect(retryReport("owner", "id", "en", source)).rejects.toMatchObject({
    status: 409,
    message:
      "We could not remove the ID page, so we deleted every file of this report. Upload the report again.",
  });
  expect(repo.requeueFailedReport).not.toHaveBeenCalled();
  expect(storage.readFileHeader).not.toHaveBeenCalled();
});

test.each([pdfTrimFailureMessage, uncheckedFilesMessage])(
  "a refused retry keeps the upload instruction %s",
  async (message) => {
    const report = { status: "failed", error: message };
    edge.findReportById.mockResolvedValueOnce(report);
    const file = {
      storagePath: "owner/id/0.pdf",
      mime: "application/pdf",
      size: 1,
      skipReason: "identity",
      pageClasses: null,
    };
    edge.listReportFiles.mockResolvedValueOnce([file]);
    await expect(retryReport("owner", "id")).rejects.toMatchObject({
      status: 409,
      message,
    });
    expect(repo.requeueFailedReport).not.toHaveBeenCalled();
  },
);

test("a deleted original does not count as a removed identity page", async () => {
  edge.findReportById.mockResolvedValueOnce({ status: "failed" });
  const file = {
    storagePath: "owner/id/0.pdf",
    mime: "application/pdf",
    size: 1,
    skipReason: "identity",
    pageClasses: null,
  };
  edge.listReportFiles.mockResolvedValueOnce([file]);
  const detail = await getReportDetail("owner", "id");
  expect(detail.files.identityRemoved).toBe(false);
});

test("a done report shows the identity removal notice for a dropped file", async () => {
  edge.findReportById.mockResolvedValueOnce({ status: "done" });
  const file = {
    storagePath: "owner/id/0.pdf",
    mime: "application/pdf",
    size: 1,
    skipReason: "identity",
    pageClasses: null,
  };
  edge.listReportFiles.mockResolvedValueOnce([file]);
  const detail = await getReportDetail("owner", "id");
  expect(detail.files.identityRemoved).toBe(true);
});

test("an identity-only file with saved classes still permits a retry", async () => {
  edge.findReportById
    .mockResolvedValueOnce({ status: "failed" })
    .mockResolvedValueOnce({ status: "queued" });
  const file = {
    storagePath: "owner/id/0.pdf",
    mime: "application/pdf",
    size: 1,
    skipReason: "identity",
    pageClasses: ["identity_document"],
  };
  edge.listReportFiles.mockResolvedValueOnce([file]);
  expect((await retryReport("owner", "id")).status).toBe("queued");
});

test("a failed report is requeued with the owner's daily retry check", async () => {
  edge.findReportById
    .mockResolvedValueOnce({ status: "failed" })
    .mockResolvedValueOnce({ status: "queued" });
  await retryReport("owner", "id");
  expect(repo.requeueFailedReport).toHaveBeenCalledWith("owner", "id", assertCanRetryReport);
});

test("report detail skips the drain when no paths are queued", async () => {
  edge.listReportFiles.mockResolvedValueOnce([]);
  await getReportDetail("owner", "id");
  expect(edge.listRemovablePaths).not.toHaveBeenCalled();
});

test("report detail returns while only its own queued files are being removed", async () => {
  edge.queued.add("owner/id/original.pdf");
  edge.queued.add("owner/id2/original.pdf");
  edge.queued.add("other/id/original.pdf");
  let release!: () => void;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  edge.remove.mockReturnValueOnce(held);
  edge.listReportFiles.mockResolvedValueOnce([]);
  expect(await getReportDetail("owner", "id")).toMatchObject({ status: "draft" });
  expect(edge.remove).toHaveBeenCalledExactlyOnceWith(["owner/id/original.pdf"]);
  release();
});

test("a failed deletion queue lookup leaves report detail available", async () => {
  edge.queued.add("owner/id/original.pdf");
  edge.listRemovablePaths.mockRejectedValueOnce(new Error("offline"));
  edge.listReportFiles.mockResolvedValueOnce([]);
  expect(await getReportDetail("owner", "id")).toMatchObject({ status: "draft" });
  expect(edge.listRemovablePaths).toHaveBeenCalledOnce();
});

test("an unknown report returns 404 without reading the deletion queue", async () => {
  vi.mocked(repo.findDetailById).mockResolvedValueOnce(undefined);
  await expect(getReportDetail("owner", "missing")).rejects.toMatchObject({ status: 404 });
  expect(edge.listRemovablePaths).not.toHaveBeenCalled();
});

test("report detail hedges the stored link and doctor question with a visit sequence", async () => {
  edge.findReportById.mockResolvedValueOnce({ status: "done" });
  edge.listReportFiles.mockResolvedValueOnce([]);
  expect(await getReportDetail("owner", "old")).toMatchObject({
    findings: [{ title, body }],
    doctorQuestions: [question],
  });
});

test("translated detail uses the hedged English keys for Hindi lookup", async () => {
  edge.findReportById.mockResolvedValueOnce({ status: "done" });
  edge.listReportFiles.mockResolvedValueOnce([]);
  expect(await getReportDetail("owner", "translated", "hi")).toMatchObject({
    findings: [{ title: hindi[title], body: hindi[body] }],
    doctorQuestions: [hindi[question]],
  });
});

test("Hindi detail restores a reopened alert body and question without calling Claude", async () => {
  edge.create.mockClear();
  edge.findReportById.mockResolvedValueOnce({ status: "done" });
  edge.listReportFiles.mockResolvedValueOnce([]);
  const storedTitle = `आपकी अल्ट्रासाउंड रिपोर्ट में लिखा है: "${study.impressionText}"`;
  edge.translations.set("reopened", {
    hi: { status: "done", text: { [settledAlert.title]: storedTitle } },
  });

  const detail = await getReportDetail("owner", "reopened", "hi");
  expect(edge.create).not.toHaveBeenCalled();
  expect(detail).toMatchObject({
    translation: "done",
    findings: [
      {
        title: storedTitle,
        body: "आपकी अल्ट्रासाउंड रिपोर्ट में यह लाइन छपी है। इस लाइन के बारे में अपने डॉक्टर से पूछें।",
      },
    ],
    doctorQuestions: [
      `मेरी अल्ट्रासाउंड रिपोर्ट में लिखा है: "${study.impressionText}" मेरे लिए इस लाइन का क्या मतलब है?`,
    ],
  });
});

const riskQuestion =
  "My Thyroid stimulating hormone is 6.1 µIU/mL. Should we retest or investigate?";
const hindiRiskQuestion = "मेरा टीएसएच 6.1 µIU/mL है। क्या हमें दोबारा जाँच या और जाँच करनी चाहिए?";

test.each([
  { language: "Hindi", translated: true },
  { language: "English", translated: false },
])(
  "Hindi detail restores the sixth question in $language without calling Claude",
  async ({ translated }) => {
    edge.create.mockClear();
    edge.findReportById.mockResolvedValueOnce({ status: "done" });
    edge.listReportFiles.mockResolvedValueOnce([]);
    const text: Record<string, string> = translated ? { [riskQuestion]: hindiRiskQuestion } : {};
    edge.translations.set("risk", { hi: { status: "done", text } });

    const detail = await getReportDetail("owner", "risk", "hi");
    expect(detail.doctorQuestions).toEqual([
      ...sixQuestions.slice(0, 5),
      translated ? hindiRiskQuestion : riskQuestion,
    ]);
    expect(edge.create).not.toHaveBeenCalled();
  },
);

function mockHindiDraft() {
  edge.findReportById.mockResolvedValue({ status: "done" });
  edge.create.mockResolvedValueOnce({
    content: [
      {
        type: "tool_use",
        id: "toolu_1",
        name: "write_hindi",
        input: { items: Object.values(hindi).map((text, i) => ({ n: i + 1, text })) },
      },
    ],
    stop_reason: "tool_use",
    usage: { input_tokens: 400, output_tokens: 80 },
  });
}

test("five failed translations pause new calls for one user but keep stored Hindi", async ({
  onTestFinished,
}) => {
  const hour = 3_600_000;
  const start = Date.now() - 2 * hour;
  const clock = vi.spyOn(Date, "now").mockReturnValue(start);
  onTestFinished(() => {
    clock.mockRestore();
    edge.create.mockReset();
  });
  edge.findReportById.mockResolvedValue({ status: "done" });
  const translate = (user = "reader", id = "old") => translateReport(user, id);
  const failure = new Error("Offline");
  edge.create.mockReset().mockRejectedValue(failure);
  for (let i = 0; i < 5; i++) await expect(translate()).rejects.toBe(failure);
  await expect(translate()).rejects.toMatchObject({
    status: 503,
    message: "We cannot write the Hindi text at the moment. Try again later.",
  });
  await expect(translate("reader", "translated")).resolves.toEqual({ status: "done" });
  expect(edge.create).toHaveBeenCalledTimes(5);
  await expect(translate("other")).rejects.toBe(failure);
  expect(edge.create).toHaveBeenCalledTimes(6);
  clock.mockReturnValue(start + hour);
  await expect(translate()).rejects.toBe(failure);
  expect(edge.create).toHaveBeenCalledTimes(7);
});

function useSaveClock() {
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
  onTestFinished(() => {
    vi.useRealTimers();
  });
}

async function expectFailedTranslation(translation: Promise<unknown>, failure: Error) {
  const rejected = expect(translation).rejects.toBe(failure);
  await vi.advanceTimersByTimeAsync(1000);
  await rejected;
}

test("Hindi saves again after one second without another Claude call", async () => {
  useSaveClock();
  const user = "translation-retry";
  for (let i = 0; i < 4; i++) recordClaudeFailure(user);
  edge.create.mockClear();
  const recovery = Date.now() + 1000;
  edge.saveTranslation.mockClear().mockImplementation(async (id, value) => {
    if (Date.now() < recovery) throw new Error("Offline");
    edge.translations.set(id, value);
    return true;
  });
  onTestFinished(() => {
    edge.saveTranslation.mockReset();
  });
  mockHindiDraft();

  const result = Promise.allSettled([translateReport(user, "old")]);
  await vi.advanceTimersByTimeAsync(0);
  expect(edge.saveTranslation).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(999);
  expect(edge.saveTranslation).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(1);
  expect(edge.saveTranslation).toHaveBeenCalledTimes(2);
  expect(await result).toEqual([{ status: "fulfilled", value: { status: "done" } }]);
  expect(edge.create).toHaveBeenCalledTimes(1);
  expect(edge.translations.get("old")?.hi).toEqual({ status: "done", text: hindi });
  expect(atClaudeFailureLimit(user)).toBe(false);
});

test("five failed Hindi saves retain usage and pause further calls", async ({ onTestFinished }) => {
  useSaveClock();
  const failure = new Error("Save failed");
  edge.saveTranslation.mockRejectedValue(failure);
  edge.insertLostUsage.mockClear();
  edge.create.mockReset();
  onTestFinished(() => {
    edge.saveTranslation.mockReset();
    edge.create.mockReset();
  });

  for (let i = 0; i < 6; i++) {
    mockHindiDraft();
    await expectFailedTranslation(translateReport("translation-save", "old"), failure);
  }
  mockHindiDraft();
  await expect(translateReport("translation-save", "other")).rejects.toMatchObject({ status: 503 });
  expect(edge.create).toHaveBeenCalledTimes(1);
  expect(edge.insertLostUsage).toHaveBeenCalledTimes(1);
});

test("translation stores Hindi under the hedged finding and question", async () => {
  mockHindiDraft();
  expect(await translateReport("owner", "old")).toEqual({ status: "done" });
  expect(edge.saveTranslation).toHaveBeenCalledWith(
    "old",
    { hi: { status: "done", text: hindi } },
    expect.objectContaining({ inputTokens: 400, outputTokens: 80 }),
    expect.any(Function),
  );
  expect(edge.insertLostUsage).toHaveBeenCalledWith(
    "owner",
    expect.objectContaining({ inputTokens: 400, outputTokens: 80 }),
    "old",
  );
});

test("a retry saves Hindi with the original usage without calling Claude again", async () => {
  useSaveClock();
  edge.create.mockClear();
  edge.insertLostUsage.mockClear();
  onTestFinished(() => {
    edge.create.mockReset();
  });
  mockHindiDraft();
  mockHindiDraft();
  const failure = new Error("Save failed");
  edge.saveTranslation.mockRejectedValueOnce(failure).mockRejectedValueOnce(failure);

  await expectFailedTranslation(translateReport("owner", "old"), failure);
  expect(edge.translations.has("old")).toBe(false);
  expect(edge.create).toHaveBeenCalledTimes(1);

  const intro = pendingSave("intro", "profile");
  intro.keep("paid", "owner", "profile", "reports:profile");
  await deleteReport("owner", "other");
  expect(intro.value).toBeUndefined();
  const retry = await translateReport("owner", "old");

  expect(edge.create).toHaveBeenCalledTimes(1);
  expect(retry).toEqual({ status: "done" });
  const translation = { hi: { status: "done", text: hindi } };
  const usage = expect.objectContaining({ inputTokens: 400, outputTokens: 80 });
  expect(edge.translations.get("old")).toEqual(translation);
  expect(edge.saveTranslation).toHaveBeenLastCalledWith(
    "old",
    translation,
    usage,
    expect.any(Function),
  );
  expect(edge.insertLostUsage).toHaveBeenCalledExactlyOnceWith("owner", usage, "old");
});

test("deleting a report discards its unsaved Hindi translation", async () => {
  useSaveClock();
  edge.create.mockReset();
  edge.queued.clear();
  onTestFinished(() => {
    edge.create.mockReset();
    edge.queued.clear();
  });
  mockHindiDraft();
  mockHindiDraft();
  const failure = new Error("Save failed");
  edge.saveTranslation.mockRejectedValueOnce(failure).mockRejectedValueOnce(failure);
  const translate = () => translateReport("delete-report", "old");
  await expectFailedTranslation(translate(), failure);
  expect(edge.create).toHaveBeenCalledTimes(1);
  expect(edge.translations.has("old")).toBe(false);

  await deleteReport("delete-report", "old");
  await expect(translate()).resolves.toEqual({ status: "done" });
  expect(edge.create).toHaveBeenCalledTimes(2);
});

test("a stale Hindi retry returns 409 and drops the kept draft without another call", async () => {
  useSaveClock();
  edge.create.mockReset();
  edge.insertLostUsage.mockClear();
  mockHindiDraft();
  mockHindiDraft();
  const translate = () => translateReport("stale-retry", "old");
  const failure = new Error("Save failed");
  const save = vi.mocked(repo.saveTranslation);
  save.mockRejectedValueOnce(failure).mockRejectedValueOnce(failure).mockResolvedValueOnce(false);

  await expectFailedTranslation(translate(), failure);
  expect(edge.create).toHaveBeenCalledTimes(1);
  vi.mocked(repo.translationStamp).mockResolvedValueOnce("retry");
  await expect(translate()).rejects.toMatchObject({
    status: 409,
    message: "The report changed. Try again.",
  });
  const skip = save.mock.lastCall![3];
  expect(skip("retry")).toBe(false);
  expect(skip("newer")).toBe(true);
  expect(edge.create).toHaveBeenCalledTimes(1);
  expect(edge.insertLostUsage).toHaveBeenCalledTimes(1);
  expect(edge.translations.has("old")).toBe(false);

  await expect(translate()).resolves.toEqual({ status: "done" });
  expect(edge.create).toHaveBeenCalledTimes(2);
  expect(edge.insertLostUsage).toHaveBeenCalledTimes(2);
});

test("a queued Hindi request retries the failed save without paying twice", async () => {
  useSaveClock();
  edge.create.mockClear();
  onTestFinished(() => {
    edge.create.mockReset();
  });
  edge.insertLostUsage.mockClear();
  mockHindiDraft();
  mockHindiDraft();
  const failure = new Error("Save failed");
  edge.saveTranslation.mockRejectedValueOnce(failure).mockRejectedValueOnce(failure);

  const queued = Promise.allSettled([
    translateReport("owner", "old"),
    translateReport("owner", "old"),
  ]);

  await vi.advanceTimersByTimeAsync(1000);
  const results = await queued;
  expect(results).toContainEqual({ status: "rejected", reason: failure });
  expect(results).toContainEqual({ status: "fulfilled", value: { status: "done" } });
  expect(edge.create).toHaveBeenCalledTimes(1);
  expect(edge.insertLostUsage).toHaveBeenCalledExactlyOnceWith(
    "owner",
    expect.objectContaining({ inputTokens: 400, outputTokens: 80 }),
    "old",
  );
});

test("two parallel translations of the same report both finish with one Claude call", async ({
  onTestFinished,
}) => {
  edge.create.mockClear();
  onTestFinished(() => {
    edge.create.mockReset();
  });
  mockHindiDraft();
  mockHindiDraft();

  const results = await Promise.all([
    translateReport("owner", "old"),
    translateReport("owner", "old"),
  ]);

  expect(edge.create).toHaveBeenCalledTimes(1);
  expect(results).toEqual([{ status: "done" }, { status: "done" }]);
  expect(edge.translations.get("old")).toEqual({ hi: { status: "done", text: hindi } });
});

test("parallel Hindi translations for one account call Claude once near the monthly cap", async ({
  onTestFinished,
}) => {
  edge.create.mockClear();
  edge.jobs.push({ outputTokens: env.CLAUDE_MONTHLY_CAP_CENTS * 1000 - 1 });
  edge.insertLostUsage.mockImplementationOnce(async (_, tokens) => {
    edge.jobs.push(tokens);
  });
  onTestFinished(() => {
    edge.jobs.length = 0;
    edge.create.mockReset();
    edge.insertLostUsage.mockReset();
  });

  const results = await Promise.allSettled(
    ["first", "second", "third"].map((id) => {
      mockHindiDraft();
      return translateReport("owner", id);
    }),
  );

  expect(edge.create).toHaveBeenCalledTimes(1);
  expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
  for (const result of results) {
    if (result.status === "rejected") expect(result.reason).toMatchObject({ status: 503 });
  }
});

test("failed draft cleanup logs only the report id and error name and preserves the storage error", async () => {
  const storageError = new Error("Signing failed");
  const cleanupError = new TypeError("Draft deletion failed");
  const signing = vi.spyOn(storage, "createSignedUploadUrl").mockRejectedValueOnce(storageError);
  const deletion = vi.spyOn(repo, "deleteReport").mockRejectedValueOnce(cleanupError);
  const lines: string[] = [];
  const output = vi
    .spyOn(console, "error")
    .mockImplementation((...args) => lines.push(args.join(" ")));
  try {
    await expect(
      createReport("owner", {
        profileId: "profile",
        files: [{ name: "report.pdf", mime: "application/pdf", size: 1024 }],
      }),
    ).rejects.toBe(storageError);
    const path = signing.mock.calls[0]?.[0];
    if (!path) throw new Error("Missing upload path");
    const reportId = path.split("/")[1];
    expect(lines).toHaveLength(1);
    expect(lines[0]).not.toContain("owner");
    expect(lines[0]).not.toContain("report.pdf");
    expect(lines[0]).not.toContain(path);
    expect(lines[0]).not.toContain(cleanupError.message);
    expect(lines[0]).not.toContain(storageError.message);
    expect(lines[0]).toBe(`create_report report=${reportId} step=cleanup error=TypeError`);
  } finally {
    output.mockRestore();
    deletion.mockRestore();
    signing.mockRestore();
  }
});

test.each(["report", "stale draft"])(
  "%s deletion survives a storage outage and the next drain retries",
  async (kind) => {
    const objects = new Set(["file"]);
    edge.remove
      .mockRejectedValueOnce(new Error("offline"))
      .mockRejectedValueOnce(new Error("offline"))
      .mockImplementation(async (paths: string[]) => paths.forEach((p) => objects.delete(p)));
    if (kind === "report") await deleteReport("owner", "id");
    else {
      await createReport("owner", {
        profileId: "profile",
        files: [{ name: "report.pdf", mime: "application/pdf", size: 1024 }],
      });
    }
    expect(objects.size).toBe(1);
    expect(edge.queued.has("file")).toBe(true);
    const { drainStorageDeletions } = await import("../storage-deletions/index.js");
    await drainStorageDeletions();
    expect(objects.size).toBe(0);
  },
);

test("only queued, paused and failed reports qualify for a refund check on deletion", () => {
  expect(reportStatuses.filter(isUnfinished)).toEqual(["queued", "paused", "failed"]);
});

test("a complete upload that stays a draft after confirmation requires a new upload", async () => {
  await expect(markReportUploaded("owner", "id")).rejects.toMatchObject({
    status: 409,
    message: "This upload is too old. Upload the report again.",
  });
});

test.each(["queued", "done"])(
  "confirmation succeeds when another request already moved the draft to %s",
  async (status) => {
    edge.findReportById
      .mockResolvedValueOnce({ status: "draft" })
      .mockResolvedValueOnce({ status });
    expect(await markReportUploaded("owner", "id")).toMatchObject({ status });
  },
);

test("a confirmed upload wakes the worker after commit", async () => {
  const { wake, commit } = watchQueue();
  edge.findReportById
    .mockResolvedValueOnce({ status: "draft" })
    .mockResolvedValueOnce({ status: "queued" });
  vi.mocked(repo.queueDraftReport).mockImplementationOnce(async () => {
    await Promise.resolve();
    commit();
  });
  await markReportUploaded("owner", "id");
  expect(wake).toHaveBeenCalledTimes(1);
  expect(commit).toHaveBeenCalledBefore(wake);
});

test("an incomplete upload does not wake the worker", async () => {
  const { wake } = watchQueue();
  edge.listReportFiles.mockResolvedValueOnce([
    { storagePath: "owner/id/0.pdf", size: 2, mime: "application/pdf" },
  ]);
  await expect(markReportUploaded("owner", "id")).rejects.toMatchObject({
    status: 409,
    message: "Some files did not finish uploading",
  });
  expect(storage.readFileHeader).not.toHaveBeenCalled();
  expect(wake).not.toHaveBeenCalled();
});
