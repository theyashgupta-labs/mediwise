import Anthropic from "@anthropic-ai/sdk";
import { policyVersion, reportStatuses } from "@mediwise/shared";
import { setImmediate } from "node:timers/promises";
import { beforeEach, expect, onTestFinished, test, vi } from "vitest";
import markerRepeat from "../../../../../packages/engine/fixtures/repeat-study.json" with { type: "json" };
import { AppError } from "../../common/errors.js";
import { pdfTrimFailureMessage, uncheckedFilesMessage } from "../../common/problem-copy.js";
import { env } from "../../config/env.js";
import { jobQueued } from "../../lib/job-wake.js";
import * as storage from "../../lib/storage.js";
import { log } from "../../middleware/logger.js";
import { assertCanRetryReport } from "../credits/index.js";
import { addUnrecordedCall, stepUsage } from "../extraction/index.js";
import { atClaudeFailureLimit, pendingSave, recordClaudeFailure } from "../spend/index.js";
import * as repo from "./reports.repo.js";
import {
  createReport,
  deleteDraftReport,
  deleteReport,
  getMarkerDetail,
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
    monthCents: 0,
    pdfPageCount: vi.fn(async (bytes: Buffer) => bytes[0] ?? 0),
    download: vi.fn<(path: string) => Promise<Buffer>>(async () => Buffer.alloc(1, 1)),
    list: vi.fn(async () => [{ name: "0.pdf", metadata: { size: 1 } }]),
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
  findVisit: async () => ({
    visit: {
      date: "2025-01-01",
      markers: [{ markerKey: "hba1c", value: 6, status: "watch", unit: "%" }],
      studies: [],
    },
    patterns: [
      {
        key: "prediabetes",
        severity: "watch",
        askDoctor: ["My blood sugar is in the prediabetes range. How often should I retest it?"],
      },
    ],
  }),
  listFindings: async (id: string) => {
    if (id.startsWith("repeat-")) {
      const [key, title] = {
        "repeat-random": ["glucose_random", "Random glucose 220 mg/dL has risk status"],
        "repeat-meal": ["glucose_postprandial", "Post-meal glucose 220 mg/dL has risk status"],
        "repeat-fasting": ["glucose_fasting", "Fasting glucose 140 mg/dL has risk status"],
      }[id] ?? ["hba1c", "HbA1c 7 % has risk status"];
      return [
        {
          ...settledRisk,
          title,
          citedKeys: [key],
          citedStudyIds: [],
        },
      ];
    }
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
      patterns:
        id === "glucose" || id.startsWith("repeat-")
          ? [
              {
                key: "prediabetes",
                name: "Prediabetes range",
                description: "In range.",
                severity: "watch",
                matched: [{ markerKey: "hba1c", name: "HbA1c", value: 6, unit: "%" }],
              },
            ]
          : [],
      narrative:
        id === "ecg"
          ? {
              sections: [
                {
                  heading: "The headline",
                  sentences: [{ text: "We could not check 1 study page.", markerKeys: [] }],
                },
              ],
            }
          : null,
      doctorQuestions: id === "risk" ? sixQuestions : id === "reopened" ? [] : [oldQuestion],
      translations: edge.translations.get(id),
    }),
  })),
  findReportById: async () => ({ profileId: "profile", ...(await edge.findReportById()) }),
  listReportFiles: edge.listReportFiles,
  listStudies: async (id: string) => (id === "reopened" ? [study] : []),
  findReportProfile: async () => ({ id: "profile", sex: "male", ancestry: "unknown" }),
  listMarkerHistory: async () =>
    [
      { value: 4.2, status: "optimal" },
      { value: 0.8, status: "risk" },
      { value: 12, status: "risk" },
      { value: 8, status: "watch" },
    ].map((row) => ({
      ...row,
      reportId: "counts",
      collectedAt: "2025-01-01",
      unit: "10^3/µL",
      calibratedLow: 2,
      calibratedHigh: 7,
    })),
  listReportMarkers: async (id: string) => {
    if (id.startsWith("repeat-")) {
      return [{ markerKey: "hba1c", value: 6, status: "watch", unit: "%" }];
    }
    if (id === "glucose") {
      return [
        { markerKey: "hba1c", value: 6, status: "watch", unit: "%" },
        { markerKey: "glucose_fasting", value: 50, status: "risk", unit: "mg/dL" },
      ];
    }
    if (id === "unchecked-first" || id === "optimal-first") {
      const count = { markerKey: "neutrophils_abs", unit: "10^3/µL" };
      const unchecked = { ...count, value: 6.8, status: null };
      const normal = { ...count, value: 5, status: "optimal", calibratedLow: 2, calibratedHigh: 7 };
      return id === "unchecked-first" ? [unchecked, normal] : [normal, unchecked];
    }
    if (id === "counts") {
      const count = {
        markerKey: "neutrophils_abs",
        unit: "10^3/µL",
        calibratedLow: 2,
        calibratedHigh: 7,
      };
      return [
        { ...count, value: 4.2, status: "optimal" },
        { ...count, value: 8, status: "watch" },
        { ...count, value: 0.8, status: "risk" },
        { ...count, value: 12, status: "risk" },
        { ...count, value: 6.5, status: "optimal", labRangeHigh: 6 },
        { ...count, value: 4.2, status: null, labRangeHigh: 4 },
      ];
    }
    if (id === "ecg") {
      return [{ markerKey: "qtc_interval", value: 410, unit: "ms", status: "optimal" }];
    }
    return id === "risk" ? markerRepeat.earlier.markers : [];
  },
  listFollowUps: async () => [],
  findReportInsights: async (id: string) => ({
    doctorQuestions: [oldQuestion],
    translations: edge.translations.get(id),
  }),
  translationStamp: vi.fn(async () => "stamp"),
  saveTranslation: edge.saveTranslation,
  queueDraftReport: vi.fn(),
  requeueFailedReport: vi.fn(),
  updateReportStatus: vi.fn(),
  deleteReport: edge.drop,
  deleteDraftReport: vi.fn(),
  deleteDraftsCreatedBefore: edge.drop,
  insertDraftReport: vi.fn(),
}));

vi.mock("../profiles/profiles.repo.js", () => ({
  findProfileById: async () => ({ id: "profile" }),
}));

vi.mock("../consents/consents.repo.js", () => ({
  listConsentsByUser: async () => [{ kind: "health_data", policyVersion, withdrawnAt: null }],
}));

vi.mock("../spend/spend.repo.js", () => ({
  listUserJobsLast30Days: async (userId: string) => [
    { usage: null, inputTokens: 0, outputTokens: userId === "owner" ? edge.monthCents * 1000 : 0 },
  ],
  listUserQuestionsLast30Days: async () => [],
  insertLostUsage: (owner: string | null, tokens: { estimate?: true }, source?: string) => {
    if (!tokens.estimate) return edge.insertLostUsage(owner, tokens, source);
  },
  deleteUsageEstimate: vi.fn(),
  listJobsThisMonth: async () => [...edge.jobs],
  listQuestionsThisMonth: async () => [],
}));

vi.mock("../storage-deletions/storage-deletions.repo.js", () => ({
  listRemovablePaths: edge.listRemovablePaths,
  finishDeletions: async () => {},
}));

vi.mock("../../lib/poppler.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../lib/poppler.js")>()),
  pdfPageCount: edge.pdfPageCount,
}));

vi.mock("../../lib/storage.js", () => ({
  readFileHeader: vi.fn(async () => Buffer.from("%PDF-")),
  remove: edge.remove,
  list: edge.list,
  download: edge.download,
  createSignedUploadUrl: async () => ({ signedUrl: "https://storage/upload" }),
}));

test.each(["unchecked-first", "optimal-first"])(
  "report detail shows the primary ANC before the unchecked count (%s)",
  async (id) => {
    edge.findReportById.mockResolvedValueOnce({ status: "done" });
    const detail = await getReportDetail("owner", id);
    expect(detail.categories.flatMap((group) => group.markers)).toMatchObject([
      { markerKey: "neutrophils_abs", value: 5, status: "optimal" },
      { markerKey: "neutrophils_abs", value: 6.8, status: "unknown" },
    ]);
  },
);

test("report detail shows each flagged count and marker detail skips repeats", async () => {
  const done = { status: "done", collectedAt: "2025-01-01" };
  edge.findReportById.mockResolvedValueOnce(done).mockResolvedValueOnce(done);
  const detail = await getReportDetail("owner", "counts");
  expect(detail.categories.flatMap((group) => group.markers)).toMatchObject([
    { value: 12, status: "risk" },
    { value: 0.8, status: "risk" },
    { value: 8, status: "watch" },
    { value: 6.5, status: "optimal" },
    { value: 4.2, status: "unknown" },
  ]);
  expect(await getMarkerDetail("owner", "counts", "neutrophils_abs")).toMatchObject({
    marker: { value: 12, status: "risk" },
    history: [{ value: 12, status: "risk" }],
    previous: null,
    next: null,
  });
});

beforeEach(() => {
  edge.monthCents = 0;
  edge.download.mockReset();
  edge.pdfPageCount.mockReset();
  vi.mocked(repo.insertDraftReport).mockClear();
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

test("Hindi detail keeps the lab ECG status and the engine page warning", async () => {
  edge.findReportById.mockResolvedValueOnce({ status: "done" });
  edge.listReportFiles.mockResolvedValueOnce([]);
  edge.translations.set("ecg", {
    hi: { status: "done", text: { "We could not check 1 study page.": "पूरा" } },
  });
  expect(await getReportDetail("owner", "ecg", "hi")).toMatchObject({
    categories: [{ key: "studies", markers: [{ markerKey: "qtc_interval", status: "optimal" }] }],
    unmapped: [],
    narrative: {
      sections: [{ sentences: [{ text: "हम रिपोर्ट का 1 पेज नहीं जाँच सके।" }] }],
    },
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

test.each(["success", "another 503"])(
  "a Hindi translation counts both calls after a 503 followed by %s",
  async (outcome) => {
    const user = `hindi-503-${outcome}`;
    for (let i = 0; i < 4; i++) recordClaudeFailure(user);
    edge.create.mockReset();
    edge.create.mockRejectedValueOnce(new Anthropic.APIError(503, {}, "Busy", new Headers()));
    edge.insertLostUsage.mockClear();
    edge.saveTranslation.mockClear();
    onTestFinished(() => {
      edge.create.mockReset();
    });
    const failed = outcome === "another 503";
    const last = new Anthropic.APIError(503, {}, "Still busy", new Headers());
    if (failed) {
      edge.findReportById.mockResolvedValue({ status: "done" });
      edge.create.mockRejectedValueOnce(last);
    } else {
      mockHindiDraft();
    }

    const result = translateReport(user, "old");
    if (failed) {
      await expect(result).rejects.toBe(last);
      expect(edge.saveTranslation).not.toHaveBeenCalled();
    } else {
      await expect(result).resolves.toEqual({ status: "done" });
      expect(edge.translations.get("old")?.hi).toEqual({ status: "done", text: hindi });
    }
    expect(edge.create).toHaveBeenCalledTimes(2);
    expect(edge.create.mock.calls[1]).toEqual(edge.create.mock.calls[0]);
    const translate = stepUsage(env.ANTHROPIC_NARRATIVE_MODEL);
    addUnrecordedCall(translate, edge.create.mock.calls[0]![0]);
    if (failed) addUnrecordedCall(translate, edge.create.mock.calls[1]![0]);
    else Object.assign(translate, { inputTokens: 400, outputTokens: 80 });
    expect(edge.insertLostUsage).toHaveBeenCalledExactlyOnceWith(
      user,
      expect.objectContaining({ usage: expect.objectContaining({ translate }) }),
      "old",
    );
    expect(atClaudeFailureLimit(user)).toBe(failed);
  },
);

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

test("draft cleanup returns 404 when another delete removes the report first", async () => {
  const lookup = repo.findReportById;
  const reads = vi.spyOn(repo, "findReportById");
  onTestFinished(() => {
    reads.mockRestore();
  });
  reads.mockImplementationOnce(lookup).mockResolvedValueOnce(undefined);
  vi.mocked(repo.deleteDraftReport).mockResolvedValueOnce({ deletedCount: 0 });
  await expect(deleteDraftReport("owner", "id")).rejects.toMatchObject({ status: 404 });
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

const pageMessage = "This report has more than 100 pages. Upload 100 pages or fewer.";
const monthMessage =
  "You reached your limit for reading reports in the last 30 days. After the limit resets, upload the report again.";

async function expectReportLimit(result: Promise<unknown>, status: number, message: string) {
  await expect(result).rejects.toBeInstanceOf(AppError);
  await expect(result).rejects.toMatchObject({ status, message });
}

test.each([100, 101])("confirmation counts %i pages across PDFs and a photo", async (total) => {
  const names = ["a.pdf", "bad.pdf", "b.pdf", "photo.jpg", "skip.pdf"];
  const files = names.map((name) => ({
    storagePath: `owner/id/${name}`,
    size: 1,
    mime: name.endsWith(".jpg") ? "image/jpeg" : "application/pdf",
    skipReason: name === "skip.pdf" ? "identity" : null,
  }));
  edge.listReportFiles.mockResolvedValueOnce(files);
  edge.list.mockResolvedValueOnce(names.map((name) => ({ name, metadata: { size: 1 } })));
  const header = vi.mocked(storage.readFileHeader);
  header.mockImplementation(async (path) =>
    path.endsWith(".jpg") ? Buffer.from([0xff, 0xd8, 0xff]) : Buffer.from("%PDF-"),
  );
  onTestFinished(() => {
    header.mockReset();
  });
  const pageCounts = new Map([
    ["owner/id/a.pdf", 60],
    ["owner/id/b.pdf", total - 61],
    ["owner/id/bad.pdf", 0],
  ]);
  const downloads = new Map<string, Buffer>();
  edge.download.mockImplementation(async (path) => {
    for (const bytes of downloads.values()) expect(bytes.byteLength).toBe(0);
    const bytes = Buffer.alloc(1, pageCounts.get(path) ?? 101);
    downloads.set(path, bytes);
    return bytes;
  });
  edge.findReportById
    .mockResolvedValueOnce({ status: "draft" })
    .mockResolvedValueOnce({ status: "queued" });

  const result = markReportUploaded("owner", "id");
  if (total === 100) {
    await expect(result).resolves.toMatchObject({ status: "queued" });
    expect(repo.queueDraftReport).toHaveBeenCalledOnce();
    expect([...downloads.keys()].sort()).toEqual([...pageCounts.keys()].sort());
    expect(edge.download).toHaveBeenCalledTimes(3);
  } else {
    await expectReportLimit(result, 422, pageMessage);
    expect(repo.queueDraftReport).not.toHaveBeenCalled();
  }
  for (const bytes of downloads.values()) expect(bytes.byteLength).toBe(0);
});

test.each([
  { limit: "pages", pages: 101, cents: 0, status: 422, message: pageMessage },
  { limit: "30 days", pages: 1, cents: 400, status: 429, message: monthMessage },
])(
  "only an operator can retry a report over the limit for $limit",
  async ({ pages, cents, status, message }) => {
    edge.monthCents = cents;
    edge.download.mockImplementation(async () => Buffer.alloc(1, pages));
    edge.findReportById.mockResolvedValue({ status: "failed" });
    const update = vi.mocked(repo.updateReportStatus).mockClear();
    await expectReportLimit(retryReport("owner", "id", "en", "user"), status, message);
    expect(repo.requeueFailedReport).not.toHaveBeenCalled();
    if (status === 422) {
      expect(update).toHaveBeenCalledWith("id", "failed", pageMessage, expect.any(Function));
      const skip = update.mock.calls[0]![3]!;
      expect(skip("failed")).toBe(false);
      expect(skip("queued")).toBe(true);
    } else {
      expect(update).not.toHaveBeenCalled();
    }

    edge.findReportById
      .mockResolvedValueOnce({ status: "failed" })
      .mockResolvedValueOnce({ status: "queued" });
    await expect(retryReport("owner", "id", "en", "operator")).resolves.toMatchObject({
      status: "queued",
    });
    expect(repo.requeueFailedReport).toHaveBeenCalledOnce();
  },
);

test("the 30-day limit blocks a report before a draft is saved", async () => {
  edge.monthCents = 400;
  const result = createReport("owner", {
    profileId: "profile",
    files: [{ name: "report.pdf", mime: "application/pdf", size: 1024 }],
  });
  await expectReportLimit(result, 429, monthMessage);
  expect(repo.insertDraftReport).not.toHaveBeenCalled();
});

test("the 30-day limit blocks a paid Hindi translation", async () => {
  edge.monthCents = 401;
  edge.create.mockClear();
  mockHindiDraft();
  onTestFinished(() => {
    edge.create.mockReset();
  });
  await expectReportLimit(
    translateReport("owner", "old"),
    503,
    "We cannot write the Hindi text at the moment. Try again later.",
  );
  expect(edge.create).not.toHaveBeenCalled();
});

test("parallel confirmations and a user retry share one PDF download at a time", async () => {
  edge.findReportById
    .mockResolvedValueOnce({ status: "draft" })
    .mockResolvedValueOnce({ status: "draft" })
    .mockResolvedValueOnce({ status: "failed" })
    .mockResolvedValue({ status: "queued" });
  for (const path of ["alice/a", "bob/b", "carol/c"]) {
    edge.listReportFiles.mockResolvedValueOnce([
      { storagePath: `${path}/0.pdf`, size: 1, mime: "application/pdf" },
    ]);
  }
  const buffers: Buffer[] = [];
  let active = 0;
  let peak = 0;
  edge.download.mockImplementation(async () => {
    for (const bytes of buffers) expect(bytes.byteLength).toBe(0);
    peak = Math.max(peak, ++active);
    await setImmediate();
    active--;
    const bytes = Buffer.alloc(1, 1);
    buffers.push(bytes);
    return bytes;
  });
  edge.pdfPageCount.mockImplementation(async () => {
    await setImmediate();
    return 1;
  });

  const results = await Promise.all([
    markReportUploaded("alice", "a"),
    markReportUploaded("bob", "b"),
    retryReport("carol", "c"),
  ]);
  expect(results.map((report) => report.status)).toEqual(["queued", "queued", "queued"]);
  expect(peak).toBe(1);
  expect(buffers).toHaveLength(3);
  for (const bytes of buffers) expect(bytes.byteLength).toBe(0);
});

async function confirmThreePdfs() {
  const paths = ["alice/a", "alice/b", "bob/c"];
  for (const path of paths) {
    edge.findReportById.mockResolvedValueOnce({ status: "draft" });
    edge.listReportFiles.mockResolvedValueOnce([
      { storagePath: `${path}/0.pdf`, size: 1, mime: "application/pdf" },
    ]);
  }
  edge.findReportById.mockResolvedValue({ status: "queued" });
  return Promise.allSettled([
    markReportUploaded("alice", "a"),
    markReportUploaded("alice", "b"),
    markReportUploaded("bob", "c"),
  ]);
}

test("a second slow PDF waits for the other account's upload", async () => {
  edge.pdfPageCount.mockImplementation(async () => {
    await setImmediate();
    return 1;
  });
  const results = await confirmThreePdfs();

  expect(results).toEqual(
    Array.from({ length: 3 }, () => ({
      status: "fulfilled",
      value: expect.objectContaining({ status: "queued" }),
    })),
  );
  expect(edge.download.mock.calls.map(([path]) => path)).toEqual([
    "alice/a/0.pdf",
    "bob/c/0.pdf",
    "alice/b/0.pdf",
  ]);
});

test("another account gets the next PDF turn after a failed count", async () => {
  edge.pdfPageCount.mockImplementationOnce(async () => {
    await setImmediate();
    throw new Error("Count failed");
  });

  const results = await confirmThreePdfs();
  expect(results).toMatchObject([
    { status: "rejected", reason: { status: 503 } },
    { status: "fulfilled", value: { status: "queued" } },
    { status: "fulfilled", value: { status: "queued" } },
  ]);
  expect(edge.download.mock.calls.map(([path]) => path)).toEqual([
    "alice/a/0.pdf",
    "bob/c/0.pdf",
    "alice/b/0.pdf",
  ]);
});

const readUnavailable = "MediWise cannot read reports at the moment. Try again later.";

test("the hard stop overrides the 30-day limit for new reports and retries", async () => {
  const previous = env.CLAUDE_HARD_STOP;
  onTestFinished(() => {
    env.CLAUDE_HARD_STOP = previous;
  });
  env.CLAUDE_HARD_STOP = true;
  edge.monthCents = 401;
  edge.findReportById.mockResolvedValueOnce({ status: "failed" });

  const result = createReport("owner", {
    profileId: "profile",
    files: [{ name: "report.pdf", mime: "application/pdf", size: 1024 }],
  });
  await expectReportLimit(
    result,
    503,
    "We do not accept new reports at the moment. Try again later.",
  );
  await expectReportLimit(retryReport("owner", "id", "en", "user"), 503, readUnavailable);
  expect(repo.insertDraftReport).not.toHaveBeenCalled();
  expect(repo.requeueFailedReport).not.toHaveBeenCalled();
});

test.each(["download", "count"])("a failed PDF %s allows the next confirmation", async (step) => {
  const bytes = Buffer.alloc(1, 1);
  const logged = vi.spyOn(log, "error").mockImplementation(() => {});
  onTestFinished(() => {
    logged.mockRestore();
  });
  const failure = Object.assign(new Error("pdfinfo /tmp/private.pdf: private text"), {
    code: "ENOENT",
  });
  if (step === "download") edge.download.mockRejectedValueOnce(failure);
  else {
    edge.download.mockResolvedValueOnce(bytes);
    edge.pdfPageCount.mockRejectedValueOnce(failure);
  }
  await expectReportLimit(markReportUploaded("owner", "id"), 503, readUnavailable);
  expect(logged).toHaveBeenCalledExactlyOnceWith(
    "report=id step=pdf_page_count error=Error code=ENOENT",
  );
  expect(repo.queueDraftReport).not.toHaveBeenCalled();
  if (step === "count") expect(bytes.byteLength).toBe(0);

  edge.findReportById
    .mockResolvedValueOnce({ status: "draft" })
    .mockResolvedValueOnce({ status: "queued" });
  await expect(markReportUploaded("owner", "id")).resolves.toMatchObject({ status: "queued" });
  expect(repo.queueDraftReport).toHaveBeenCalledOnce();
});

test("a PDF count failure prevents a user retry from queueing", async () => {
  edge.findReportById.mockResolvedValueOnce({ status: "failed" });
  edge.pdfPageCount.mockRejectedValueOnce(new Error("pdfinfo unavailable"));
  await expectReportLimit(retryReport("owner", "id"), 503, readUnavailable);
  expect(repo.requeueFailedReport).not.toHaveBeenCalled();
});

test("a report with risk glucose uses blood sugar wording for its stored pattern", async () => {
  edge.findReportById.mockResolvedValueOnce({ status: "done" });
  const detail = await getReportDetail("owner", "glucose");
  expect(detail.patterns).toMatchObject([
    {
      key: "prediabetes",
      name: "Blood sugar",
      severity: "risk",
      matched: [{ markerKey: "hba1c" }, { markerKey: "glucose_fasting", value: 50 }],
    },
  ]);
});

test("a risk reading stored only in a repeat finding changes the report pattern", async () => {
  edge.findReportById.mockResolvedValueOnce({ status: "done" });
  const detail = await getReportDetail("owner", "repeat-sugar");
  expect(detail.patterns).toMatchObject([
    { name: "Blood sugar", severity: "risk", matched: [{ markerKey: "hba1c", value: 7 }] },
  ]);
});

test.each([
  ["repeat-sugar", "en", "Blood sugar", "hba1c", 7, "A blood sugar value is at risk status."],
  [
    "repeat-fasting",
    "hi",
    "ब्लड शुगर",
    "glucose_fasting",
    140,
    "ब्लड शुगर की एक वैल्यू जोखिम की स्थिति में है।",
  ],
] as const)(
  "share %s uses %s risk text for a stored repeat",
  async (id, locale, name, key, value, question) => {
    edge.findReportById.mockResolvedValueOnce({ status: "done" });
    const detail = await getReportDetail("owner", id, locale, { alone: true });
    expect(detail.patterns).toMatchObject([
      {
        name,
        severity: "risk",
        matched: expect.arrayContaining([expect.objectContaining({ markerKey: key, value })]),
      },
    ]);
    expect(detail.doctorQuestions).toContainEqual(expect.stringContaining(question));
    expect(detail.doctorQuestions.join(" ")).not.toMatch(/prediabetes|प्रीडायबिटीज़/i);
    expect(detail.findings.some((finding) => finding.body.includes("Settled by"))).toBe(false);
  },
);

test.each(["repeat-random", "repeat-meal"])("share %s keeps the watch pattern", async (id) => {
  edge.findReportById.mockResolvedValueOnce({ status: "done" });
  const detail = await getReportDetail("owner", id, "en", { alone: true });
  expect(detail.patterns).toMatchObject([{ name: "Prediabetes range", severity: "watch" }]);
  expect(detail.doctorQuestions).toContainEqual(expect.stringContaining("prediabetes range"));
});
