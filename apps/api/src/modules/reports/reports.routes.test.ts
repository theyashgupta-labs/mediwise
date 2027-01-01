import { readFile, stat } from "node:fs/promises";
import { setImmediate } from "node:timers/promises";
import { type EngineValue, runEngine } from "@mediwise/engine";
import { policyVersion } from "@mediwise/shared";
import { Hono } from "hono";
import { beforeEach, expect, test, vi } from "vitest";
import { handleError } from "../../common/problem.js";
import { env } from "../../config/env.js";
import type { AuthEnv } from "../../middleware/auth.js";
import { runPaidCall } from "../spend/index.js";
import { reportsRoutes } from "./reports.routes.js";
import { backfillReportTitles, egfrEquation } from "./reports.service.js";

const store = vi.hoisted(() => {
  type Report = {
    id: string;
    owner: string;
    profileId: string;
    status: string;
    error?: string;
    createdAt: Date;
    note?: string | null;
    title?: string | null;
    titleEdited?: boolean;
    dateAmbiguous?: boolean;
    coverage?: number;
    score?: number;
  };
  type File = {
    id?: string;
    reportId: string;
    storagePath: string;
    mime?: string;
    size: number;
    name?: string;
    pageClasses?: string[] | null;
    skipReason?: string | null;
    hasStoredCopy?: boolean;
  };
  const reports: Report[] = [];
  const files: File[] = [];
  const objects = new Map<string, number>();
  const jobs: string[] = [];
  const markerRows: object[] = [];
  const followUpRows: object[] = [];
  const historyRows: object[] = [];
  const studyRows: object[] = [];
  const findingRows: object[] = [];
  const visits = new Map<string, object>();
  const links: object[] = [];
  const insights: { current?: object; usage?: object } = {};
  const credits = new Map<string, { balance: number; readsToday: number }>();
  const waiting = (owner: string) =>
    reports.filter((r) => r.owner === owner && ["draft", "queued", "paused"].includes(r.status))
      .length;
  const view = ({
    id,
    profileId,
    status,
    error,
    createdAt,
    note,
    title,
    titleEdited,
    dateAmbiguous,
    coverage,
    score,
  }: Report) => ({
    id,
    profileId,
    status,
    error,
    createdAt,
    note: note ?? null,
    title: title ?? null,
    titleEdited: titleEdited ?? false,
    dateAmbiguous: dateAmbiguous ?? false,
    coverage,
    score,
    markerCount: 0,
  });
  const find = (owner: string, id: string) =>
    reports.find((report) => report.id === id && report.owner === owner);
  const queued: string[] = [];
  const drop = (match: (report: Report) => boolean) => {
    const gone = reports.filter(match);
    gone.forEach((report) => reports.splice(reports.indexOf(report), 1));
    const ids = gone.map((report) => report.id);
    queued.push(
      ...files.filter((file) => ids.includes(file.reportId)).map((file) => file.storagePath),
    );
    return { deletedCount: ids.length };
  };
  return {
    queued,
    reports,
    files,
    objects,
    jobs,
    markerRows,
    followUpRows,
    historyRows,
    studyRows,
    findingRows,
    visits,
    links,
    insights,
    credits,
    findingsRepo: {
      findVisit: async (id: string) => ({ visit: visits.get(id) }),
      listFindings: async () => [...findingRows],
      findVisits: async (ids: string[]) =>
        new Map(
          ids.flatMap((id) => {
            const visit = visits.get(id);
            return visit ? [[id, { profileId: aliceProfile, patterns: [], visit }] as const] : [];
          }),
        ),
    },
    linksRepo: {
      listLinks: async () => links,
      listReportsAfter: async () => [],
      listVisitDates: async () => [],
    },
    profilesRepo: {
      findProfileById: async (owner: string, id: string) =>
        owner === "alice" && id === aliceProfile ? { id, isSelf: true } : undefined,
    },
    storage: {
      download: async () => readFile(new URL("../../../fixtures/two-pages.pdf", import.meta.url)),
      readFileHeader: vi.fn(async (path: string) =>
        path.endsWith(".jpg") ? Buffer.from([0xff, 0xd8, 0xff]) : Buffer.from("%PDF-"),
      ),
      createSignedUploadUrl: async (path: string) => ({ signedUrl: `https://storage/${path}` }),
      list: async (prefix: string) =>
        [...objects]
          .filter(([path]) => path.startsWith(`${prefix}/`))
          .map(([path, size]) => ({ name: path.slice(prefix.length + 1), metadata: { size } })),
      remove: async (paths: string[]) => paths.forEach((path) => objects.delete(path)),
    },
    repo: {
      findDetailById: async (owner: string, id: string) => {
        const report = find(owner, id);
        if (!report) return undefined;
        return {
          report: { ...view(report), canRetry: true, labName: null },
          date: report.createdAt.toISOString().slice(0, 10),
          insights: () => insights.current,
        };
      },
      findReportById: async (owner: string, id: string) => {
        const report = find(owner, id);
        return report && { ...view(report), canRetry: true };
      },
      listReportFiles: async (reportId: string) =>
        files.filter((file) => file.reportId === reportId),
      listReportSiblings: async (owner: string, profileId: string, limit: number) =>
        reports
          .filter((r) => r.owner === owner && r.profileId === profileId && r.status !== "draft")
          .slice(0, limit)
          .map(({ id, title, status, createdAt }) => ({
            id,
            title,
            status,
            collectedAt: null,
            createdAt,
          })),
      listReportsByProfile: async (owner: string, profileId: string, limit: number) =>
        reports
          .filter((r) => r.owner === owner && r.profileId === profileId && r.status !== "draft")
          .map((report) => ({ ...view(report), cursor: report.createdAt.toISOString() }))
          .slice(0, limit),
      insertDraftReport: async (
        owner: string,
        report: { id: string; profileId: string },
        reportFiles: { storagePath: string; size: number }[],
        check: (usage: { balance: number; readsToday: number; waiting: number }) => void,
      ) => {
        check({
          ...(credits.get(owner) ?? { balance: 0, readsToday: 0 }),
          waiting: waiting(owner),
        });
        reports.push({ ...report, owner, status: "draft", createdAt: new Date() });
        files.push(...reportFiles.map((file) => ({ ...file, reportId: report.id })));
      },
      queueDraftReport: async (owner: string, id: string) => {
        const report = find(owner, id);
        if (report?.status !== "draft") return;
        report.status = "queued";
        jobs.push(id);
      },
      deleteReport: async (owner: string, id: string) =>
        drop(
          (r) =>
            r.owner === owner && r.id === id && (r.status !== "processing" || !jobs.includes(id)),
        ),
      deleteDraftsCreatedBefore: async (owner: string, before: Date) =>
        drop((r) => r.owner === owner && r.status === "draft" && r.createdAt < before),
      listReportMarkers: async () => [...markerRows],
      listFollowUps: async () => followUpRows,
      findReportInsights: async () => insights.current,
      translationStamp: async () => "stamp",
      saveTranslation: async (
        _id: string,
        translations: object,
        usage: object,
        skip: (latest: string) => boolean,
      ) => {
        insights.usage = usage;
        if (skip("stamp")) return false;
        insights.current = { ...insights.current, translations };
        return true;
      },
      listStudies: async () => studyRows,
      findReportProfile: async (owner: string, id: string) =>
        find(owner, id) && { id: aliceProfile, sex: "male", ancestry: "south_asian" },
      listMarkerHistory: async () => historyRows,
      listTranslationJobTokens: async () => [],
      findReadJobTokens: async () => ({ usage: null, inputTokens: 10_000, outputTokens: 1_000 }),
      updateReportNote: async (owner: string, id: string, note: string | null) => {
        const report = find(owner, id);
        if (!report) return undefined;
        report.note = note;
        return { note };
      },
      updateReportTitle: async (owner: string, id: string, title: string, titleEdited: boolean) => {
        const report = find(owner, id);
        if (!report) return undefined;
        Object.assign(report, { title, titleEdited });
        return { title, titleEdited };
      },
      findTitleFacts: async (id: string) => {
        const report = reports.find((stored) => stored.id === id);
        return (
          report && {
            collectedAt: "2025-02-01",
            createdAt: report.createdAt,
            markerKeys: [
              ...Array.from({ length: 44 }, (_, i) => `marker_${i}`),
              "marker_0",
              null,
              "systolic_bp",
            ],
            studies: [
              { kind: "ultrasound" as const, performedAt: "2025-02-01" },
              { kind: "ultrasound" as const, performedAt: "2025-02-11" },
            ],
          }
        );
      },
      listRuleTitledReportIds: async () =>
        reports.filter((report) => !report.titleEdited).map((report) => report.id),
      saveRuleTitle: async (id: string, title: string) => {
        const report = reports.find((stored) => stored.id === id);
        if (report && !report.titleEdited) report.title = title;
      },
      requeueFailedReport: async (
        owner: string,
        id: string,
        check: (uploads: number, waiting: number) => void,
      ) => {
        const report = find(owner, id);
        if (report?.status !== "failed") return;
        check(credits.get(owner)?.readsToday ?? 0, waiting(owner));
        report.status = "queued";
        jobs.push(id);
      },
    },
  };
});
const aliceProfile = vi.hoisted(() => "5f0c6a8e-6c1a-4a39-9c43-2c1f7c3e2a10");

vi.mock("./reports.repo.js", () => store.repo);
vi.mock("../profiles/profiles.repo.js", () => store.profilesRepo);
vi.mock("../spend/spend.repo.js", () => ({
  insertLostUsage: (owner: string | null, tokens: { estimate?: true }, source?: string) => {
    if (!tokens.estimate) return edge.insertLostUsage(owner, tokens, source);
  },
  deleteUsageEstimate: vi.fn(),
  listUserJobsLast30Days: async () => [],
  listUserQuestionsLast30Days: async () => [],
  listJobsThisMonth: async () => [],
  listQuestionsThisMonth: async () => [],
}));

vi.mock("../storage-deletions/storage-deletions.repo.js", () => ({
  listRemovablePaths: async (after?: string) => (after ? [] : store.queued.slice(0, 1000)),
  finishDeletions: async () => {},
}));
vi.mock("../../lib/storage.js", () => store.storage);
vi.mock("../findings/findings.repo.js", () => store.findingsRepo);
vi.mock("../links/links.repo.js", () => store.linksRepo);
const consentVersions = vi.hoisted(() => new Map<string, string>());
vi.mock("../consents/consents.repo.js", () => ({
  listConsentsByUser: async (userId: string) => {
    const policyVersion = consentVersions.get(userId);
    return policyVersion
      ? [{ kind: "health_data", policyVersion, acceptedAt: new Date(), withdrawnAt: null }]
      : [];
  },
}));
const edge = vi.hoisted(() => ({ create: vi.fn(), insertLostUsage: vi.fn() }));
vi.mock("../../lib/anthropic.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../lib/anthropic.js")>()),
  anthropic: { messages: { create: edge.create } },
}));

const app = new Hono<AuthEnv>()
  .use(async (c, next) => {
    c.set("userId", c.req.header("x-user") ?? "alice");
    await next();
  })
  .route("/reports", reportsRoutes);
app.onError(handleError);

const mb = 1024 * 1024;
const pdf = { name: "report.pdf", mime: "application/pdf", size: 3 * mb };
const photo = { name: "page.jpg", mime: "image/jpeg", size: 2 * mb };

function call(method: string, path: string, user = "alice", body?: object) {
  return app.request(path, {
    method,
    headers: { "x-user": user, "Content-Type": "application/json" },
    body: body && JSON.stringify(body),
  });
}

async function create(files: object[]) {
  const res = await call("POST", "/reports", "alice", { profileId: aliceProfile, files });
  return { res, body: (await res.json()) as { id: string; uploadUrls: string[] } };
}

function uploadAll(urls: string[], sizes: number[]) {
  urls.forEach((url, i) => store.objects.set(url.replace("https://storage/", ""), sizes[i] ?? 0));
}

async function list() {
  const res = await call("GET", `/reports?profileId=${aliceProfile}`);
  return ((await res.json()) as { items: { id: string; status: string }[] }).items;
}

beforeEach(() => {
  edge.create.mockReset();
  edge.insertLostUsage.mockClear();
  store.reports.length = 0;
  store.files.length = 0;
  store.jobs.length = 0;
  store.findingRows.length = 0;
  store.visits.clear();
  store.links.length = 0;
  store.markerRows.length = 0;
  store.followUpRows.length = 0;
  store.historyRows.length = 0;
  store.studyRows.length = 0;
  store.insights.current = undefined;
  store.objects.clear();
  store.queued.length = 0;
  store.credits.clear();
  store.credits.set("alice", { balance: 50, readsToday: 0 });
  consentVersions.clear();
  consentVersions.set("alice", policyVersion);
  env.CLAUDE_HARD_STOP = false;
});

test("GET /reports rejects a cursor longer than the stored microsecond timestamp", async () => {
  const path = `/reports?profileId=${aliceProfile}&cursor=2026-01-01T00:00:00`;
  expect((await call("GET", `${path}.123456Z`)).status).toBe(200);
  const res = await call("GET", `${path}.1234567Z`);
  expect(res.status).toBe(400);
  expect(res.headers.get("Content-Type")).toContain("application/problem+json");
  expect(await res.json()).toMatchObject({ status: 400 });
});

test("GET /reports rejects a cursor with year 0000", async () => {
  const res = await call("GET", `/reports?profileId=${aliceProfile}&cursor=0000-01-01T00:00:00Z`);
  expect(res.status).toBe(400);
  expect(res.headers.get("Content-Type")).toContain("application/problem+json");
  expect(await res.json()).toMatchObject({ status: 400 });
});

test("the picker requires a profile UUID and returns only the caller's reports", async () => {
  const item = {
    id: "00000000-0000-4000-8000-000000000123",
    title: "Blood panel",
    status: "done",
    createdAt: new Date("2026-04-01T12:00:00Z"),
  };
  store.reports.push({ ...item, owner: "alice", profileId: aliceProfile });
  const path = `/reports/siblings?profileId=${aliceProfile}`;
  const response = await call("GET", path);
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({
    items: [{ ...item, collectedAt: null, createdAt: item.createdAt.toISOString() }],
  });
  expect(await (await call("GET", path, "bob")).json()).toEqual({ items: [] });
  expect((await call("GET", "/reports/siblings")).status).toBe(400);
  expect((await call("GET", "/reports/siblings?profileId=bad")).status).toBe(400);
});

test("a PDF and a set of photos become two queued reports with their files in storage", async () => {
  const one = await create([pdf]);
  const two = await create([photo, photo]);
  expect(one.res.status).toBe(201);
  expect(one.body.uploadUrls).toEqual([`https://storage/alice/${one.body.id}/0.pdf`]);
  expect(two.body.uploadUrls).toHaveLength(2);
  expect(await list()).toEqual([]);

  uploadAll(one.body.uploadUrls, [pdf.size]);
  uploadAll(two.body.uploadUrls, [photo.size, photo.size]);
  for (const { id } of [one.body, two.body]) {
    const res = await call("POST", `/reports/${id}/uploaded`);
    expect(await res.json()).toMatchObject({ id, status: "queued" });
  }

  expect((await list()).map((report) => report.status)).toEqual(["queued", "queued"]);
  expect(store.jobs).toEqual([one.body.id, two.body.id]);
  expect(store.objects.size).toBe(3);
});

test("PDFs and photos in one upload become one report with one upload URL per file", async () => {
  const { res, body } = await create([pdf, pdf, photo]);
  expect(res.status).toBe(201);
  expect(body.uploadUrls).toEqual([
    `https://storage/alice/${body.id}/0.pdf`,
    `https://storage/alice/${body.id}/1.pdf`,
    `https://storage/alice/${body.id}/2.jpg`,
  ]);
  expect(store.files.map((file) => file.name)).toEqual(["report.pdf", "report.pdf", "page.jpg"]);
});

test("POST /reports refuses HEIC before creating a report", async () => {
  const { size } = await stat(new URL("../../../fixtures/heic/photo.heic", import.meta.url));
  const { res, body } = await create([{ name: "photo.heic", mime: "image/heic", size }]);
  expect(res.status).toBe(400);
  expect(body).toMatchObject({
    detail: expect.stringContaining("Upload a PDF or photos in JPEG, PNG or WebP"),
  });
  expect(store.reports).toEqual([]);
  expect(store.files).toEqual([]);
});

test("a renamed HEIC after a valid PDF prevents the entire upload", async () => {
  const heic = await readFile(new URL("../../../fixtures/heic/photo.heic", import.meta.url));
  const { body } = await create([pdf, { ...photo, size: heic.length }]);
  uploadAll(body.uploadUrls, [pdf.size, heic.length]);
  store.storage.readFileHeader
    .mockResolvedValueOnce(Buffer.from("%PDF-"))
    .mockResolvedValueOnce(Buffer.from(heic.subarray(0, 1024)));

  const res = await call("POST", `/reports/${body.id}/uploaded`);
  expect(res.status).toBe(422);
  expect(await res.json()).toMatchObject({ title: "Upload a PDF or photos in JPEG, PNG or WebP" });
  expect(store.jobs).toEqual([]);
  expect(store.reports[0]?.status).toBe("draft");
});

test("21 files and a 30 MB file are refused with a 400", async () => {
  expect((await create(Array(21).fill(photo))).res.status).toBe(400);
  expect((await create([{ ...pdf, size: 30 * mb }])).res.status).toBe(400);
  expect(store.reports).toEqual([]);
});

test("a report lists its other documents, its skipped duplicates and a removed identity page", async () => {
  const { body } = await create([pdf]);
  store.files.length = 0;
  const file = (
    name: string,
    pageClasses: string[] | null,
    skipReason: string | null = null,
    hasStoredCopy = true,
  ) =>
    store.files.push({
      reportId: body.id,
      storagePath: "",
      size: 1,
      name,
      mime: name.endsWith(".jpg") ? photo.mime : pdf.mime,
      pageClasses,
      skipReason,
      hasStoredCopy,
    });
  file("lab-a.pdf", ["lab_panel", "lab_panel", "imaging_report"]);
  file("medical-reports.pdf", null, "duplicate");
  file("deleted-copy.pdf", null, "duplicate", false);
  file("usg.pdf", ["imaging_report"]);
  file("mer-id.pdf", ["examination_form", "identity_document"]);
  file("aadhaar.jpg", ["identity_document"], "identity");
  file("discharge.pdf", ["other"]);
  file("chest-xray.jpg", ["raw_image"]);

  const res = await call("GET", `/reports/${body.id}`);

  const detail = (await res.json()) as { files: unknown };
  expect(JSON.stringify(detail)).not.toContain('"mime"');
  expect(detail.files).toEqual({
    otherDocuments: [{ name: "discharge.pdf", documentClass: "other" }],
    images: ["chest-xray.jpg"],
    duplicates: ["medical-reports.pdf"],
    identityRemoved: true,
  });
});

test("a report for another user's profile returns 404", async () => {
  const res = await call("POST", "/reports", "bob", { profileId: aliceProfile, files: [pdf] });
  expect(res.status).toBe(404);
});

test("another user cannot read, confirm or delete a report", async () => {
  const { body } = await create([pdf]);
  expect((await call("GET", `/reports/${body.id}`, "bob")).status).toBe(404);
  expect((await call("POST", `/reports/${body.id}/uploaded`, "bob")).status).toBe(404);
  expect((await call("DELETE", `/reports/${body.id}`, "bob")).status).toBe(404);
});

test("confirming before every file arrives, or with a different size, returns 409", async () => {
  const { body } = await create([photo, photo]);
  uploadAll(body.uploadUrls.slice(0, 1), [photo.size]);
  const missing = await call("POST", `/reports/${body.id}/uploaded`);
  expect(missing.status).toBe(409);
  expect(await missing.json()).toMatchObject({ title: "Some files did not finish uploading" });
  uploadAll(body.uploadUrls, [photo.size, 9 * mb]);
  const wrongSize = await call("POST", `/reports/${body.id}/uploaded`);
  expect(wrongSize.status).toBe(409);
  expect(await wrongSize.json()).toMatchObject({ title: "Some files did not finish uploading" });
  expect(store.jobs).toEqual([]);
});

test("confirming twice adds one job", async () => {
  const { body } = await create([pdf]);
  uploadAll(body.uploadUrls, [pdf.size]);
  await call("POST", `/reports/${body.id}/uploaded`);
  expect((await call("POST", `/reports/${body.id}/uploaded`)).status).toBe(200);
  expect(store.jobs).toHaveLength(1);
});

test("deleting a report removes its files, and an unfinished read returns 409", async () => {
  const { body } = await create([pdf]);
  uploadAll(body.uploadUrls, [pdf.size]);
  expect((await call("DELETE", `/reports/${body.id}`)).status).toBe(204);
  expect(store.objects.size).toBe(0);
  expect((await call("GET", `/reports/${body.id}`)).status).toBe(404);

  const busy = await create([pdf]);
  const report = store.reports.find((r) => r.id === busy.body.id);
  if (report) report.status = "processing";
  store.jobs.push(busy.body.id);
  expect((await call("DELETE", `/reports/${busy.body.id}`)).status).toBe(409);
});

async function createDraftMinutesAgo(minutes: number) {
  const { body } = await create([pdf]);
  uploadAll(body.uploadUrls, [pdf.size]);
  const report = store.reports.find((r) => r.id === body.id);
  if (!report) throw new Error("Expected a draft");
  report.createdAt = new Date(Date.now() - minutes * 60 * 1000);
  return report.id;
}

test("listing reports leaves all stores unchanged and a stale draft readable", async () => {
  const id = await createDraftMinutesAgo(61);
  const { reports, files, jobs, credits, objects, queued } = store;
  const before = structuredClone({ reports, files, jobs, credits, objects, queued });

  expect(await list()).toEqual([]);
  expect({ reports, files, jobs, credits, objects, queued }).toEqual(before);
  expect((await call("GET", `/reports/${id}`)).status).toBe(200);
});

test("a user with one credit can replace a stale draft and its files are deleted", async () => {
  store.credits.set("alice", { balance: 1, readsToday: 0 });
  const id = await createDraftMinutesAgo(61);
  const { res, body } = await create([pdf]);

  expect(res.status).toBe(201);
  expect(store.reports.map((report) => report.id)).toEqual([body.id]);
  expect((await call("GET", `/reports/${id}`)).status).toBe(404);
  expect(store.objects.size).toBe(0);
});

test("creating a report keeps a 59-minute-old draft and its file", async () => {
  const id = await createDraftMinutesAgo(59);
  expect((await create([pdf])).res.status).toBe(201);
  expect((await call("GET", `/reports/${id}`)).status).toBe(200);
  expect(store.objects.size).toBe(1);
});

function stored(row: object) {
  return {
    markerKey: null,
    rawName: "",
    value: null,
    valueText: null,
    unit: null,
    printedValue: null,
    printedUnit: null,
    labRangeLow: null,
    labRangeHigh: null,
    status: null,
    calibratedLow: null,
    calibratedHigh: null,
    derived: false,
    ...row,
  };
}

test("an unfinished report returns its status and profile with empty sections", async () => {
  const { body } = await create([pdf]);
  const res = await call("GET", `/reports/${body.id}`);
  expect(await res.json()).toMatchObject({
    status: "draft",
    profileId: aliceProfile,
    moveFirst: [],
    categories: [],
    followUps: [],
    patterns: [],
    doctorQuestions: [],
    narrative: null,
    header: { capped: false },
  });
});

test("a saved note comes back with the report, and an empty note clears it", async () => {
  const { body } = await create([pdf]);
  const note = "  Tired for two weeks. Started walking daily.  ";

  const saved = await call("PUT", `/reports/${body.id}/note`, "alice", { note });
  expect(saved.status).toBe(200);
  expect(await saved.json()).toEqual({ note: note.trim() });
  expect(await (await call("GET", `/reports/${body.id}`)).json()).toMatchObject({
    note: note.trim(),
  });

  await call("PUT", `/reports/${body.id}/note`, "alice", { note: " " });
  expect(await (await call("GET", `/reports/${body.id}`)).json()).toMatchObject({ note: null });
});

test("a renamed report keeps the user's title, and an empty title gives back the rule title", async () => {
  const { body } = await create([pdf]);
  const renamed = await call("PUT", `/reports/${body.id}/title`, "alice", {
    title: "  Feb checkup and scans  ",
  });
  expect(renamed.status).toBe(200);
  expect(await renamed.json()).toEqual({ title: "Feb checkup and scans", titleEdited: true });
  expect(await (await call("GET", `/reports/${body.id}`)).json()).toMatchObject({
    header: { title: "Feb checkup and scans", titleEdited: true },
  });

  const restored = await call("PUT", `/reports/${body.id}/title`, "alice", { title: "" });
  expect(await restored.json()).toEqual({
    title: "1 to 11 Feb 2025 · blood panel (46 markers), ultrasound x2",
    titleEdited: false,
  });
});

test("a title of 61 characters returns 400, and another user's report returns 404", async () => {
  const { body } = await create([pdf]);
  const long = await call("PUT", `/reports/${body.id}/title`, "alice", { title: "a".repeat(61) });
  expect(long.status).toBe(400);
  expect(JSON.stringify(await long.json())).toContain("Write 60 characters or fewer");
  expect((await call("PUT", `/reports/${body.id}/title`, "bob", { title: "Hi" })).status).toBe(404);
});

test("the backfill sets the rule title of every report the user did not rename", async () => {
  const first = (await create([pdf])).body;
  const second = (await create([pdf])).body;
  await call("PUT", `/reports/${second.id}/title`, "alice", { title: "My own title" });

  expect(await backfillReportTitles()).toBe(1);
  const title = async (id: string) =>
    ((await (await call("GET", `/reports/${id}`)).json()) as { header: { title: string } }).header
      .title;
  expect(await title(first.id)).toBe("1 to 11 Feb 2025 · blood panel (46 markers), ultrasound x2");
  expect(await title(second.id)).toBe("My own title");
});

test("a note of 1,001 characters returns 400, and another user's report returns 404", async () => {
  const { body } = await create([pdf]);

  expect(
    (await call("PUT", `/reports/${body.id}/note`, "alice", { note: "a".repeat(1000) })).status,
  ).toBe(200);
  const long = await call("PUT", `/reports/${body.id}/note`, "alice", { note: "a".repeat(1001) });
  expect(long.status).toBe(400);
  expect(JSON.stringify(await long.json())).toContain("Write 1,000 characters or fewer");
  expect((await call("PUT", `/reports/${body.id}/note`, "bob", { note: "Hi" })).status).toBe(404);
});

test("only ADMIN_USER_ID sees the Claude cost of a report, in cents", async () => {
  const { body } = await create([pdf]);
  env.ADMIN_USER_ID = "admin-user";
  expect(await (await call("GET", `/reports/${body.id}`)).json()).not.toHaveProperty("costCents");

  env.ADMIN_USER_ID = "alice";
  expect(await (await call("GET", `/reports/${body.id}`)).json()).toMatchObject({ costCents: 3 });
  env.ADMIN_USER_ID = undefined;
});

test("a done report returns its stored patterns, findings, doctor questions and narrative", async () => {
  const { body } = await create([pdf]);
  const report = store.reports.find((r) => r.id === body.id);
  if (report) report.status = "done";
  const narrative = {
    sections: [{ heading: "The headline", sentences: [{ text: "One.", markerKeys: [] }] }],
  };
  store.insights.current = {
    patterns: [{ key: "gout_risk", matched: [{ markerKey: "uric_acid" }] }],
    doctorQuestions: ["My uric acid is high. What is my risk of gout?"],
    narrative,
  };
  const finding = {
    kind: "change",
    severity: "watch",
    title: "Uric acid worsening: 6.1 mg/dL in Jan 2024, 7.9 mg/dL in Feb 2025",
    body: "Uric acid rose by 1.8 mg/dL.",
    citedKeys: ["uric_acid"],
    citedStudyIds: [],
  };
  store.findingRows.push(finding);

  const detail = await (await call("GET", `/reports/${body.id}`)).json();

  expect(detail).toMatchObject({
    patterns: [{ key: "gout_risk", matched: [{ markerKey: "uric_acid" }] }],
    findings: [{ ...finding, sequence: null }],
    doctorQuestions: ["My uric acid is high. What is my risk of gout?"],
    narrative,
  });
});

test("an alert that a linked later ultrasound settles leaves the findings, the questions and the headline", async () => {
  const { body } = await create([pdf]);
  const report = store.reports.find((r) => r.id === body.id);
  if (report) report.status = "done";
  const line = "A 4.2 x 3.1 cm complex mass in the right adnexa.";
  const ultrasound = { kind: "ultrasound", bodyRegion: "Pelvis", result: null, measurements: [] };
  if (report) report.createdAt = new Date("2025-02-10T00:00:00Z");
  store.studyRows.push({ ...ultrasound, id: "study-a", impressionText: line, pageIndex: 0 });
  store.visits.set("report-b", {
    date: "2025-03-24",
    labName: null,
    markers: [],
    studies: [{ ...ultrasound, id: "study-b", impression: "No adnexal mass is seen." }],
  });
  store.links.push({
    id: "link-1",
    earlierReportId: body.id,
    laterReportId: "report-b",
    kind: "repeat",
    createdBy: "detector",
    state: "proposed",
    other: { id: "report-b", labName: "Riverside Diagnostics", date: "2025-03-24" },
  });
  const alert = {
    kind: "study_alert",
    severity: "risk",
    title: `Your ultrasound report says: "${line}"`,
    body: "Your ultrasound report prints this line. Ask your doctor about this line of the report.",
    citedKeys: [],
    citedStudyIds: ["study-a"],
  };
  store.findingRows.push(alert);
  store.insights.current = {
    patterns: [],
    doctorQuestions: [`My ultrasound report says: "${line}" What does this line mean for me?`],
    narrative: {
      sections: [
        {
          heading: "The headline",
          sentences: [
            { text: "Ask your doctor about a line in your ultrasound report.", markerKeys: [] },
            { text: "Most markers are optimal.", markerKeys: [] },
          ],
        },
      ],
    },
  };

  type Detail = {
    findings: object[];
    settled: object[];
    doctorQuestions: string[];
    narrative: { sections: { sentences: object[] }[] };
    links: object[];
  };
  const detail = (await (await call("GET", `/reports/${body.id}`)).json()) as Detail;

  expect(detail.findings).toEqual([]);
  expect(detail.settled).toEqual([
    {
      kind: "study_alert",
      title: alert.title,
      state: "settled",
      earlier: { reportId: body.id, date: "2025-02-10", labName: null, text: line },
      later: {
        reportId: "report-b",
        date: "2025-03-24",
        labName: null,
        text: "No adnexal mass is seen.",
      },
    },
  ]);
  expect(detail.doctorQuestions).toEqual([]);
  expect(detail.narrative.sections[0]?.sentences).toEqual([
    { text: "Most markers are optimal.", markerKeys: [] },
  ]);
  expect(detail.links).toEqual([
    {
      id: "link-1",
      kind: "repeat",
      state: "proposed",
      createdBy: "detector",
      role: "earlier",
      other: { id: "report-b", labName: "Riverside Diagnostics", date: "2025-03-24" },
    },
  ]);

  store.links.length = 0;
  const open = (await (await call("GET", `/reports/${body.id}`)).json()) as Detail;
  expect(open.findings).toEqual([{ ...alert, sequence: null }]);
  expect(open.settled).toEqual([]);
});

test("a done report without stored insights returns empty patterns and no narrative", async () => {
  const { body } = await create([pdf]);
  const report = store.reports.find((r) => r.id === body.id);
  if (report) report.status = "done";
  store.insights.current = { patterns: null, doctorQuestions: null, narrative: null };

  const detail = await (await call("GET", `/reports/${body.id}`)).json();

  expect(detail).toMatchObject({ patterns: [], doctorQuestions: [], narrative: null });
});

test("a done report lists its studies impression first, keeps a film with its X-ray, and shows BMI with the vitals", async () => {
  const { body } = await create([pdf]);
  const report = store.reports.find((r) => r.id === body.id);
  if (report) report.status = "done";
  store.files.length = 0;
  store.files.push(
    {
      id: "file-lab",
      reportId: body.id,
      storagePath: "",
      size: 1,
      name: "lab-a.pdf",
      pageClasses: ["lab_panel", "imaging_report"],
    },
    {
      id: "file-film",
      reportId: body.id,
      storagePath: "",
      size: 1,
      name: "chest-xray.jpg",
      pageClasses: ["raw_image"],
    },
  );
  store.studyRows.push({
    id: "study-1",
    kind: "ultrasound",
    bodyRegion: "Abdomen and pelvis",
    findingsText: "Liver: increased echogenicity",
    impressionText: "Grade I fatty liver.",
    familyHistory: null,
    performedAt: "2025-02-01",
    signedBy: "Dr. A",
    pageIndex: 0,
    fileName: "usg.pdf",
    filmFileId: "file-film",
    filmName: "chest-xray.jpg",
    measurements: [
      {
        studyId: "study-1",
        key: "spleen_length",
        value: 9,
        valueText: null,
        unit: "cm",
        printedRange: null,
        status: null,
      },
      {
        studyId: "study-1",
        key: "liver_length",
        value: 13,
        valueText: null,
        unit: "cm",
        printedRange: null,
        status: "optimal",
      },
      {
        studyId: "study-1",
        key: "made_up",
        value: 1,
        valueText: null,
        unit: null,
        printedRange: null,
        status: null,
      },
    ],
  } as never);
  store.markerRows.push(
    stored({
      markerKey: "bmi",
      rawName: "Body mass index",
      value: 26.5,
      unit: "kg/m²",
      status: "watch",
      calibratedLow: 18.5,
      calibratedHigh: 22.9,
      derived: true,
    }),
  );

  const detail = (await (await call("GET", `/reports/${body.id}`)).json()) as {
    studies: unknown[];
    files: { images: string[] };
    moveFirst: unknown[];
    derived: unknown[];
    categories: { key: string; markers: { markerKey: string }[] }[];
  };

  expect(detail.studies).toEqual([
    expect.objectContaining({
      kind: "ultrasound",
      impression: "Grade I fatty liver.",
      findings: "Liver: increased echogenicity",
      fileName: "usg.pdf",
      page: 1,
      filmName: "chest-xray.jpg",
      measurements: [
        expect.objectContaining({
          key: "liver_length",
          name: "Liver length",
          value: 13,
          status: "optimal",
        }),
        expect.objectContaining({ key: "spleen_length", status: "unknown" }),
      ],
    }),
  ]);
  expect(detail.files.images).toEqual([]);
  expect(detail.categories).toEqual([
    expect.objectContaining({
      key: "vitals",
      markers: [expect.objectContaining({ markerKey: "bmi" })],
    }),
  ]);
  expect(detail.derived).toEqual([]);
  expect(detail.moveFirst).toEqual([]);
});

test("a core marker printed as text counts as measured, so the score is not shown as capped", async () => {
  const { body } = await create([pdf]);
  const report = store.reports.find((r) => r.id === body.id);
  if (report) Object.assign(report, { status: "done", coverage: 50, score: 82 });
  store.markerRows.push(
    stored({ markerKey: "hemoglobin", value: 14 }),
    stored({ markerKey: "glucose_fasting", value: 90 }),
    stored({ markerKey: "hba1c", value: 5.2 }),
    stored({ markerKey: "creatinine", value: 0.9 }),
    stored({ markerKey: "alt", value: 22 }),
    stored({ markerKey: "hdl_cholesterol", value: 58 }),
    stored({ markerKey: "triglycerides", value: 95 }),
    stored({ markerKey: "tsh", value: null, valueText: "<0.01" }),
  );

  const detail = await (await call("GET", `/reports/${body.id}`)).json();
  expect(detail).toMatchObject({
    header: {
      coverage: { measured: 8, core: 16, pct: 50 },
      capped: false,
    },
  });
});

test.each([false, true])(
  "report detail hides reversed bounds with stored lab range %s",
  async (legacy) => {
    const { body } = await create([pdf]);
    const report = store.reports.find((r) => r.id === body.id);
    if (report) report.status = "done";
    store.markerRows.push(
      stored({
        markerKey: "ferritin",
        value: 5,
        printedValue: 5,
        printedUnit: "ng/mL",
        unit: "ng/mL",
        status: "risk",
        calibratedLow: 30,
        calibratedHigh: 13,
        ...(legacy && { labRangeLow: 30, labRangeHigh: 13 }),
      }),
    );
    const detail = await (await call("GET", `/reports/${body.id}`)).json();
    const expected = {
      markerKey: "ferritin",
      status: "risk",
      deviation: -1.471,
      labRange: null,
      unreadLabRange: legacy ? { printed: { low: 30, high: 13, unit: "ng/mL" } } : null,
      calibratedRange: null,
    };
    expect(detail).toMatchObject({
      moveFirst: [expected],
      categories: [{ key: "iron", markers: [expected] }],
    });
  },
);

test("report detail ranks critical hemoglobin without a range before other risks", async () => {
  const { body } = await create([pdf]);
  const report = store.reports.find((r) => r.id === body.id);
  if (report) report.status = "done";
  store.markerRows.push(
    stored({
      markerKey: "glucose_fasting",
      value: 160,
      unit: "mg/dL",
      status: "risk",
      calibratedLow: 70,
      calibratedHigh: 99,
    }),
    stored({ markerKey: "hemoglobin", value: 6, unit: "g/dL", status: "risk" }),
  );
  const detail = await (await call("GET", `/reports/${body.id}`)).json();
  expect(detail).toMatchObject({
    moveFirst: [
      { markerKey: "hemoglobin", deviation: -Number.MAX_SAFE_INTEGER, calibratedRange: null },
      { markerKey: "glucose_fasting", deviation: 2.103 },
    ],
  });
});

test("a done report groups markers by catalog category with catalog copy, ranks move first and lists ratios, unmapped and unmeasured", async () => {
  const { body } = await create([pdf]);
  const report = store.reports.find((r) => r.id === body.id);
  if (report) Object.assign(report, { status: "done", coverage: 19 });
  store.markerRows.push(
    stored({ markerKey: "hemoglobin", rawName: "Hb", valueText: "see above" }),
    stored({
      markerKey: "hemoglobin",
      rawName: "Haemoglobin",
      value: 10,
      unit: "g/dL",
      status: "risk",
      calibratedLow: 13,
      calibratedHigh: 17,
    }),
    stored({
      markerKey: "tsh",
      value: 2,
      unit: "uIU/mL",
      status: "optimal",
      calibratedLow: 0.5,
      calibratedHigh: 2.5,
    }),
    stored({
      markerKey: "glucose_fasting",
      value: 105,
      unit: "mg/dL",
      status: "watch",
      calibratedLow: 70,
      calibratedHigh: 99,
    }),
    stored({
      markerKey: "tc_hdl_ratio",
      value: 3.5,
      unit: "ratio",
      status: "optimal",
      calibratedHigh: 4.5,
      derived: true,
    }),
    stored({ rawName: "HBsAg", valueText: "Non Reactive" }),
  );
  store.followUpRows.push(
    {
      kind: "retest",
      markerKey: "hemoglobin",
      title: "Retest",
      why: "Low",
      nextAction: "Book",
      rank: 1,
    },
    {
      kind: "measure",
      markerKey: "lipoprotein_a",
      title: "Measure",
      why: "Missing",
      nextAction: "Ask",
      rank: 2,
    },
  );

  const detail = await (await call("GET", `/reports/${body.id}`)).json();

  expect(detail).toMatchObject({
    header: {
      coverage: { measured: 3, core: 16 },
      capped: true,
      formula: expect.stringMatching(/weighted mean/),
    },
    moveFirst: [
      { markerKey: "hemoglobin", severity: "critical", deviation: -0.75 },
      { markerKey: "glucose_fasting", severity: "out_of_optimal" },
    ],
    categories: [
      { key: "metabolic", markers: [{ markerKey: "glucose_fasting" }] },
      { key: "thyroid", markers: [{ markerKey: "tsh", status: "optimal", deviation: 0 }] },
      {
        key: "blood_count",
        markers: [
          {
            markerKey: "hemoglobin",
            description: expect.stringMatching(/\w/),
            value: 10,
            labRange: null,
            calibratedRange: { low: 13, high: 17 },
          },
        ],
      },
    ],
    derived: [{ markerKey: "tc_hdl_ratio", name: "Total cholesterol to HDL ratio" }],
    unmapped: [{ rawName: "HBsAg", valueText: "Non Reactive" }],
    followUps: [
      { kind: "retest", next: "Book a retest in 8 to 12 weeks. Take both reports to your doctor." },
      { kind: "measure" },
    ],
    unmeasured: [{ markerKey: "lipoprotein_a" }],
  });
});

test("a report from abroad shows the printed unit beside the canonical one, HbA1c once, the eGFR equation and the date flag", async () => {
  const { body } = await create([pdf]);
  const report = store.reports.find((r) => r.id === body.id);
  if (report) Object.assign(report, { status: "done", dateAmbiguous: true });
  store.markerRows.push(
    stored({
      markerKey: "creatinine",
      rawName: "Creatinine",
      value: 1,
      unit: "mg/dL",
      printedValue: 88.4,
      printedUnit: "umol/L",
      status: "optimal",
    }),
    stored({
      markerKey: "hba1c",
      rawName: "HbA1c",
      value: 6.5,
      unit: "%",
      printedValue: 6.5,
      printedUnit: "%",
      status: "watch",
    }),
    stored({
      markerKey: "hba1c",
      rawName: "HbA1c",
      value: 48,
      unit: "mmol/mol",
      printedValue: 48,
      printedUnit: "mmol/mol",
    }),
    stored({
      markerKey: "egfr",
      rawName: "eGFR (CKD-EPI 2009)",
      value: 92,
      unit: "mL/min/1.73m²",
      printedValue: 92,
      printedUnit: "mL/min/1.73m2",
      status: "optimal",
    }),
  );

  const detail = (await (await call("GET", `/reports/${body.id}`)).json()) as {
    header: { dateAmbiguous: boolean };
    categories: { markers: { markerKey: string }[] }[];
  };
  const rows = detail.categories.flatMap((c) => c.markers);

  expect(detail.header.dateAmbiguous).toBe(true);
  expect(rows.filter((row) => row.markerKey === "hba1c")).toEqual([
    expect.objectContaining({ value: 6.5, unit: "%", printed: null }),
  ]);
  expect(rows).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        markerKey: "creatinine",
        value: 1,
        unit: "mg/dL",
        printed: { value: 88.4, unit: "umol/L" },
        equation: null,
      }),
      expect.objectContaining({ markerKey: "egfr", printed: null, equation: "CKD-EPI 2009" }),
    ]),
  );
});

test("a marker page returns its profile id, the row, its South Asian watch band and source, history, copy, follow-ups and neighbours", async () => {
  const { body } = await create([pdf]);
  const report = store.reports.find((r) => r.id === body.id);
  if (report) report.status = "done";
  const ldl = { markerKey: "ldl_cholesterol", unit: "mg/dL", calibratedHigh: 99 };
  store.markerRows.push(
    stored({ markerKey: "glucose_fasting", value: 90, unit: "mg/dL", status: "optimal" }),
    stored({ ...ldl, value: 140, status: "risk" }),
    stored({ markerKey: "tsh", value: 2, unit: "uIU/mL", status: "optimal" }),
  );
  store.followUpRows.push(
    {
      kind: "retest",
      markerKey: "ldl_cholesterol",
      title: "Retest LDL",
      why: "",
      nextAction: "",
      rank: 1,
    },
    { kind: "retest", markerKey: "tsh", title: "Retest TSH", why: "", nextAction: "", rank: 2 },
  );
  const earlier = "6f9c1d2e-0b7a-4c55-8f3e-1a2b3c4d5e6f";
  const createdAt = new Date("2026-01-01T00:00:00Z");
  store.historyRows.push(
    {
      reportId: earlier,
      collectedAt: "2025-06-01",
      createdAt,
      value: 3.1,
      unit: "mmol/L",
      status: null,
    },
    {
      reportId: earlier,
      collectedAt: "2025-06-01",
      createdAt,
      value: 120,
      unit: "mg/dL",
      status: "watch",
    },
    {
      reportId: body.id,
      collectedAt: "2026-03-01",
      createdAt,
      value: 140,
      unit: "mg/dL",
      status: "risk",
    },
  );

  const res = await call("GET", `/reports/${body.id}/markers/ldl_cholesterol`);

  expect(await res.json()).toMatchObject({
    profile: { id: aliceProfile, ancestry: "south_asian", sex: "male" },
    marker: {
      markerKey: "ldl_cholesterol",
      value: 140,
      status: "risk",
      deviation: expect.any(Number),
    },
    watchRange: { low: null, high: 129 },
    calibratedSource: { id: "lai2023" },
    history: [
      { reportId: earlier, value: 120, status: "watch" },
      { reportId: body.id, value: 140, status: "risk" },
    ],
    knowledge: { whatItIs: expect.stringMatching(/LDL/) },
    southAsianNote: expect.stringMatching(/Lipid Association of India/),
    sources: expect.arrayContaining([expect.objectContaining({ id: "lai2023" })]),
    followUps: [{ title: "Retest LDL" }],
    previous: { markerKey: "glucose_fasting" },
    next: { markerKey: "tsh" },
  });
});

test("on a date with two reports, the marker page history keeps the point of the open report", async () => {
  const { body } = await create([pdf]);
  const report = store.reports.find((r) => r.id === body.id);
  if (report) report.status = "done";
  store.markerRows.push(stored({ markerKey: "tsh", value: 2, unit: "uIU/mL", status: "optimal" }));
  const createdAt = new Date("2026-01-01T00:00:00Z");
  const sameDay = "6f9c1d2e-0b7a-4c55-8f3e-1a2b3c4d5e6f";
  store.historyRows.push(
    {
      reportId: body.id,
      collectedAt: "2026-03-01",
      createdAt,
      value: 2,
      unit: "uIU/mL",
      status: "optimal",
    },
    {
      reportId: sameDay,
      collectedAt: "2026-03-01",
      createdAt,
      value: 2.4,
      unit: "uIU/mL",
      status: "optimal",
    },
  );

  const res = await call("GET", `/reports/${body.id}/markers/tsh`);

  expect(await res.json()).toMatchObject({ history: [{ reportId: body.id, value: 2 }] });
});

test.each([
  ["the prior point", null, "risk", true],
  ["the open report", "optimal", null, true],
  ["only a later point", "optimal", "risk", false],
] as const)(
  "marker history comparison evidence when uncertainty is on %s",
  async (_, priorStatus, currentStatus, unchecked) => {
    const { body } = await create([pdf]);
    store.reports.find((report) => report.id === body.id)!.status = "done";
    const hb = { markerKey: "hemoglobin", unit: "gm%" };
    store.markerRows.push(stored({ ...hb, value: 8, status: currentStatus }));
    const earlier = "6f9c1d2e-0b7a-4c55-8f3e-1a2b3c4d5e6f";
    const later = "9e2b4189-92f9-47fd-bb93-9a559cec6efe";
    const createdAt = new Date("2026-04-01T00:00:00Z");
    store.historyRows.push(
      {
        ...hb,
        reportId: earlier,
        collectedAt: "2025-06-01",
        createdAt,
        value: 21,
        status: priorStatus,
      },
      {
        ...hb,
        reportId: body.id,
        collectedAt: "2026-03-01",
        createdAt,
        value: 8,
        status: currentStatus,
      },
      { ...hb, reportId: later, collectedAt: "2026-04-01", createdAt, value: 18, status: null },
    );

    const res = await call("GET", `/reports/${body.id}/markers/hemoglobin`);
    expect(res.status).toBe(200);
    const { history } = (await res.json()) as { history: { comparisonUnchecked?: true }[] };
    expect(history.map(({ comparisonUnchecked: _flag, ...point }) => point)).toEqual([
      {
        reportId: earlier,
        collectedAt: "2025-06-01",
        createdAt: createdAt.toISOString(),
        value: 21,
        status: priorStatus ?? "unknown",
      },
      {
        reportId: body.id,
        collectedAt: "2026-03-01",
        createdAt: createdAt.toISOString(),
        value: 8,
        status: currentStatus ?? "unknown",
      },
      {
        reportId: later,
        collectedAt: "2026-04-01",
        createdAt: createdAt.toISOString(),
        value: 18,
        status: "unknown",
      },
    ]);
    expect(history.map(({ comparisonUnchecked }) => comparisonUnchecked)).toEqual([
      undefined,
      unchecked ? true : undefined,
      undefined,
    ]);
  },
);

test("a marker that is not in the report, or a report of another user, returns 404", async () => {
  const { body } = await create([pdf]);
  const report = store.reports.find((r) => r.id === body.id);
  if (report) report.status = "done";
  store.markerRows.push(stored({ markerKey: "tsh", value: 2, unit: "uIU/mL", status: "optimal" }));
  expect((await call("GET", `/reports/${body.id}/markers/ldl_cholesterol`)).status).toBe(404);
  expect((await call("GET", `/reports/${body.id}/markers/tsh`, "bob")).status).toBe(404);
  expect((await call("GET", `/reports/${body.id}/markers/TSH`)).status).toBe(400);
});

test("a retry at the daily read limit returns 429 and leaves the report failed", async () => {
  const { body } = await create([pdf]);
  const report = store.reports.find((r) => r.id === body.id);
  if (report) report.status = "failed";
  store.credits.set("alice", { balance: 1, readsToday: 10 });

  const res = await call("POST", `/reports/${body.id}/retry`);
  expect(res.status).toBe(429);
  expect(report?.status).toBe("failed");
  expect(store.jobs).toEqual([]);
});

test("retrying a failed report queues it again, and any other status returns 409", async () => {
  const { body } = await create([pdf]);
  expect((await call("POST", `/reports/${body.id}/retry`)).status).toBe(409);
  const report = store.reports.find((r) => r.id === body.id);
  if (report) report.status = "failed";
  expect((await call("POST", `/reports/${body.id}/retry`, "bob")).status).toBe(404);
  const res = await call("POST", `/reports/${body.id}/retry`);
  expect(await res.json()).toMatchObject({ id: body.id, status: "queued" });
  expect(store.jobs).toEqual([body.id]);
});

test("a user with no free credit gets 402, and drafts in flight hold their credit", async () => {
  store.credits.set("alice", { balance: 2, readsToday: 0 });
  expect((await create([pdf])).res.status).toBe(201);
  expect((await create([pdf])).res.status).toBe(201);
  const { res, body } = await create([pdf]);
  expect(res.status).toBe(402);
  expect(body).toMatchObject({ status: 402, title: "You have no report credits left." });
  expect(store.reports).toHaveLength(2);
});

test("the sixth read in one day returns 429", async () => {
  store.credits.set("alice", { balance: 50, readsToday: 4 });
  expect((await create([pdf])).res.status).toBe(201);
  expect((await create([pdf])).res.status).toBe(429);
});

test("a user with no health data consent gets a 403 that names it, and no draft is stored", async () => {
  consentVersions.delete("alice");
  const { res, body } = await create([pdf]);
  expect(res.status).toBe(403);
  expect(body).toMatchObject({ status: 403, missingConsent: "health_data" });
  expect(store.reports).toEqual([]);
});

test("a health data consent for an older policy version gets the same 403", async () => {
  consentVersions.set("alice", "2026-10-13");
  const { res, body } = await create([pdf]);
  expect(res.status).toBe(403);
  expect(body).toMatchObject({ missingConsent: "health_data" });
});

test("confirming an upload after the health data consent lapsed returns 403 and queues nothing", async () => {
  const { body } = await create([pdf]);
  uploadAll(body.uploadUrls, [pdf.size]);
  consentVersions.set("alice", "2026-10-13");
  const res = await call("POST", `/reports/${body.id}/uploaded`);
  expect(res.status).toBe(403);
  expect(await res.json()).toMatchObject({ missingConsent: "health_data" });
  expect(store.jobs).toEqual([]);
});

test("retrying a failed report without the health data consent returns 403 and queues nothing", async () => {
  const { body } = await create([pdf]);
  const report = store.reports.find((r) => r.id === body.id);
  if (report) report.status = "failed";
  consentVersions.delete("alice");
  const res = await call("POST", `/reports/${body.id}/retry`);
  expect(res.status).toBe(403);
  expect(await res.json()).toMatchObject({ missingConsent: "health_data" });
  expect(store.jobs).toEqual([]);
});

test("with CLAUDE_HARD_STOP every new report returns 503", async () => {
  env.CLAUDE_HARD_STOP = true;
  expect((await create([pdf])).res.status).toBe(503);
  expect(store.reports).toEqual([]);
});

async function doneReport(translations?: object) {
  const { body } = await create([pdf]);
  const report = store.reports.find((r) => r.id === body.id);
  if (report) report.status = "done";
  store.markerRows.push(
    stored({
      markerKey: "tsh",
      rawName: "TSH",
      value: 12,
      unit: "µIU/mL",
      status: "risk",
      calibratedLow: 0.45,
      calibratedHigh: 4.12,
    }),
  );
  store.followUpRows.push({
    kind: "retest",
    markerKey: "tsh",
    title: "Retest Thyroid stimulating hormone in 8 to 12 weeks",
    why: "Your Thyroid stimulating hormone is well outside your calibrated range.",
    nextAction: "Book a retest in 8 to 12 weeks.",
    rank: 1,
  });
  store.findingRows.push({
    kind: "risk",
    severity: "risk",
    title: "TSH 12 has risk status",
    body: "TSH is 12 µIU/mL, above the optimal range.",
    citedKeys: ["tsh"],
    citedStudyIds: [],
  });
  store.insights.current = {
    patterns: [],
    doctorQuestions: ["My TSH is 12. What could explain it?"],
    narrative: {
      sections: [
        {
          heading: "The headline",
          sentences: [{ text: "TSH is the one to move first.", markerKeys: ["tsh"] }],
        },
      ],
    },
    translations,
  };
  return body.id;
}

const hindiText = {
  "TSH is the one to move first.": "सबसे पहले TSH पर काम करें।",
  "TSH 12 has risk status": "TSH 12 जोखिम स्थिति में है",
  "TSH is 12 µIU/mL, above the optimal range.": "TSH 12 µIU/mL है, सबसे अच्छी रेंज से ऊपर।",
  "My TSH is 12. What could explain it?": "मेरा TSH 12 है। इसकी क्या वजह हो सकती है?",
};

type Detail = {
  categories: { label: string; markers: { name: string; description: string }[] }[];
  followUps: { title: string }[];
  narrative: { sections: { sentences: { text: string; markerKeys: string[] }[] }[] };
  findings: { title: string; body: string }[];
  doctorQuestions: string[];
  translation?: string;
  knowledge: { whatItIs: string };
};

async function readJson(path: string, language?: string) {
  return (await (await read(path, language)).json()) as Detail;
}

function read(path: string, language?: string) {
  return app.request(path, {
    headers: { "x-user": "alice", ...(language ? { "Accept-Language": language } : {}) },
  });
}

test("the English report is the same byte for byte with no language, with English, and with a Hindi translation stored", async () => {
  const id = await doneReport();
  const plain = await (await read(`/reports/${id}`)).text();
  expect(await (await read(`/reports/${id}`, "en")).text()).toBe(plain);
  expect(await (await read(`/reports/${id}`, "en-IN,en;q=0.9")).text()).toBe(plain);
  store.insights.current = {
    ...store.insights.current,
    translations: { hi: { status: "done", text: hindiText } },
  };
  expect(await (await read(`/reports/${id}`)).text()).toBe(plain);
  expect(plain).not.toContain("translation");
  expect(plain).not.toMatch(/\p{Script=Devanagari}/u);
});

test("a report restores hepatitis warnings by reason and replaces unknown steps", async () => {
  const id = await doneReport();
  const row = { kind: "retest", title: "Old title", why: "Old reason" };
  const hbsag = {
    ...row,
    markerKey: "hbsag",
    why: "HBsAg is reactive. This result can mean that the hepatitis B virus is in your blood now.",
    rank: 2,
  };
  const antiHbs = { ...row, markerKey: "anti_hbs", rank: 3 };
  const hcv = { ...row, markerKey: "hcv_antibody", rank: 4 };
  for (const item of [hbsag, antiHbs, hcv]) {
    store.followUpRows.push({ ...item, nextAction: "Old step" });
  }
  const detail = await readJson(`/reports/${id}`);
  const fallback = "Ask your doctor to read the full report.";
  expect(detail.followUps.slice(1)).toEqual([
    {
      ...hbsag,
      next: "Ask your doctor about a confirmatory test. Do not start treatment before your doctor confirms the result.",
    },
    { ...antiHbs, next: fallback },
    { ...hcv, next: fallback },
  ]);
  const hindi = await readJson(`/reports/${id}`, "hi");
  expect(hindi.followUps[1]).toMatchObject({
    next: "पुष्टि वाले टेस्ट के बारे में अपने डॉक्टर से पूछें। डॉक्टर के नतीजे की पुष्टि करने से पहले इलाज शुरू न करें।",
  });
  expect(hindi.followUps[2]).toEqual({
    ...antiHbs,
    next: "अपने डॉक्टर से पूरी रिपोर्ट पढ़ने को कहें।",
  });
});

test("a missing marker keeps the urgent reason in both locales", async () => {
  const id = await doneReport();
  const row = {
    kind: "retest",
    markerKey: null,
    title: "Old title",
    why: "With high blood sugar they can signal a dangerous lack of insulin that needs urgent care.",
    rank: 2,
  };
  store.followUpRows.push({ ...row, nextAction: "Old step" });
  const en = await readJson(`/reports/${id}`, "fr");
  const hi = await readJson(`/reports/${id}`, "hi-IN");
  expect(en.followUps[1]).toEqual({ ...row, next: "Ask your doctor to read the full report." });
  expect(hi.followUps[1]).toEqual({ ...row, next: "अपने डॉक्टर से पूरी रिपोर्ट पढ़ने को कहें।" });
});

test("a Hindi report shows catalog copy, follow-ups and the stored translation in Hindi, with names as printed", async () => {
  const id = await doneReport({ hi: { status: "done", text: hindiText } });
  const detail = await readJson(`/reports/${id}`, "hi");
  const marker = detail.categories[0]?.markers[0];
  expect(detail.categories[0]?.label).toBe("थायरॉइड");
  expect(marker?.name).toBe("Thyroid stimulating hormone");
  expect(marker?.description).toMatch(/\p{Script=Devanagari}/u);
  expect(detail.followUps[0]?.title).toBe(
    "8 से 12 हफ़्ते में Thyroid stimulating hormone का दोबारा टेस्ट करें",
  );
  expect(detail.narrative.sections[0]?.sentences[0]).toEqual({
    text: "सबसे पहले TSH पर काम करें।",
    markerKeys: ["tsh"],
  });
  expect(detail.findings[0]).toMatchObject({
    title: "TSH 12 जोखिम स्थिति में है",
    body: "TSH 12 µIU/mL है, सबसे अच्छी रेंज से ऊपर।",
  });
  expect(detail.doctorQuestions).toEqual(["मेरा TSH 12 है। इसकी क्या वजह हो सकती है?"]);
  expect(detail.translation).toBe("done");

  const page = await readJson(`/reports/${id}/markers/tsh`, "hi");
  expect(page.knowledge.whatItIs).toContain("TSH");
  expect(page.knowledge.whatItIs).toMatch(/\p{Script=Devanagari}/u);
});

test("a Hindi report with no translation keeps the Claude text in English and says it is missing", async () => {
  const id = await doneReport();
  const detail = await readJson(`/reports/${id}`, "hi");
  expect(detail.translation).toBe("missing");
  expect(detail.narrative.sections[0]?.sentences[0]?.text).toBe("TSH is the one to move first.");
  expect(detail.findings[0]?.title).toBe("TSH 12 has risk status");
});

const pressureRisk = stored({
  markerKey: "systolic_bp",
  value: 164,
  unit: "mmHg",
  status: "risk",
});

test("an open pressure risk precedes six watch findings and keeps stored questions", async () => {
  const id = await doneReport();
  store.markerRows.push(pressureRisk);
  const titles = Array.from({ length: 6 }, (_, i) => `Measurement ${i + 1}`);
  const questions = titles.map((title) => `What does ${title} mean?`);
  store.insights.current = { doctorQuestions: questions };
  for (const title of titles) {
    store.findingRows.push({
      kind: "study",
      severity: "watch",
      title,
      body: "Review this result.",
      citedKeys: [],
      citedStudyIds: ["scan"],
    });
  }
  const detail = await readJson(`/reports/${id}`);
  expect(detail.findings.map(({ title }) => title)).toEqual([
    "TSH 12 has risk status",
    "Systolic blood pressure 164 mmHg has risk status",
    ...titles,
  ]);
  expect(detail.doctorQuestions).toEqual(questions);
  store.insights.current = { doctorQuestions: questions.slice(0, 5) };
  expect((await readJson(`/reports/${id}`)).doctorQuestions).toEqual([
    "My Systolic blood pressure is 164 mmHg. Should we retest or investigate?",
    ...questions.slice(0, 5),
  ]);
});

test("the owner sees each risk measurement once per study and keeps its stored body", async () => {
  const id = await doneReport();
  const liver = { key: "liver_length", value: 19, unit: "cm", status: "risk" };
  const spleen = { key: "spleen_length", value: 18, unit: "cm", status: "risk" };
  store.studyRows.push(
    { id: "a", kind: "ultrasound", pageIndex: 0, measurements: [liver, spleen] },
    { id: "b", kind: "ultrasound", pageIndex: 1, measurements: [liver] },
  );
  const title = "Liver length 19 cm has risk status";
  const body = "The first scan lists a liver length of 19 cm.";
  store.findingRows.push({
    kind: "study",
    severity: "risk",
    title,
    body,
    citedKeys: [],
    citedStudyIds: ["a"],
  });
  const detail = await readJson(`/reports/${id}`);
  expect(detail.findings).toMatchObject([
    { title: "TSH 12 has risk status" },
    { title, body, citedStudyIds: ["a"] },
    { title: "Spleen length 18 cm has risk status", citedStudyIds: ["a"] },
    { title, citedStudyIds: ["b"] },
  ]);
  expect(detail.doctorQuestions).toEqual(["My TSH is 12. What could explain it?"]);
});

test("a translated owner report uses Hindi for restored and repaired risk text", async () => {
  const id = await doneReport();
  const name = "Hepatitis B surface antigen";
  const title = `${name} null has risk status`;
  store.markerRows.push(
    pressureRisk,
    stored({ markerKey: "hbsag", valueText: "Reactive", status: "risk" }),
  );
  store.findingRows.push({
    kind: "risk",
    severity: "risk",
    title,
    body: "This report has this result. Ask your doctor about this result.",
    citedKeys: ["hbsag"],
    citedStudyIds: [],
  });
  store.insights.current = {
    doctorQuestions: [`My ${name} is  text. Should we retest or investigate?`],
  };
  expect((await readJson(`/reports/${id}`, "hi")).translation).toBe("missing");
  store.insights.current = {
    ...store.insights.current,
    translations: { hi: { status: "done", text: { ...hindiText, [title]: "पुराना नतीजा" } } },
  };
  const detail = await readJson(`/reports/${id}`, "hi");
  expect(detail.findings[0]?.title).toBe(hindiText["TSH 12 has risk status"]);
  expect(detail.findings[1]?.title).toContain(`${name} Reactive जोखिम`);
  expect(detail.findings[2]?.title).toContain("Systolic blood pressure 164 mmHg जोखिम");
  for (const finding of detail.findings.slice(1)) expect(finding.body).toContain("नतीजा");
  expect(detail.doctorQuestions).toHaveLength(2);
  for (const question of detail.doctorQuestions) expect(question).toContain("जाँच");
  expect(detail.doctorQuestions.join(" ")).toContain("Reactive");
  expect(detail.doctorQuestions.join(" ")).toContain("164 mmHg");
});

const hindiResponse = {
  content: [
    {
      type: "tool_use",
      id: "toolu_1",
      name: "write_hindi",
      input: {
        items: Object.values(hindiText).map((text, i) => ({ n: i + 1, text })),
      },
    },
  ],
  stop_reason: "tool_use",
  usage: { input_tokens: 900, output_tokens: 400 },
};

test("a queued Hindi request returns 404 without calling Claude if the report was deleted", async () => {
  const id = await doneReport();
  const [, response] = await Promise.all([
    runPaidCall("alice", async () => {
      await setImmediate();
      store.reports.pop();
      store.insights.current = undefined;
    }),
    call("POST", `/reports/${id}/translation`),
  ]);

  expect(response.status).toBe(404);
  expect(edge.create).not.toHaveBeenCalled();
});

test("a queued Hindi request returns 409 without calling Claude if the report is no longer done", async () => {
  const id = await doneReport();
  const [, response] = await Promise.all([
    runPaidCall("alice", async () => {
      await setImmediate();
      store.reports[0]!.status = "processing";
    }),
    call("POST", `/reports/${id}/translation`),
  ]);

  expect(response.status).toBe(409);
  expect(edge.create).not.toHaveBeenCalled();
});

test("a queued Hindi request sends only the current names, narrative, findings and questions", async () => {
  const id = await doneReport();
  const insights = store.insights.current;
  const finding = store.findingRows[0]!;
  const marker = store.markerRows[0]!;
  store.insights.current = {
    doctorQuestions: ["When should I check Ferritin?"],
    narrative: { sections: [{ sentences: [{ text: "Ferritin is low." }] }] },
  };
  store.findingRows[0] = { ...finding, title: "Low Ferritin", body: "Check Ferritin again." };
  store.markerRows[0] = stored({ markerKey: "ferritin" });
  edge.create.mockResolvedValue(hindiResponse);

  const [, response] = await Promise.all([
    runPaidCall("alice", async () => {
      await setImmediate();
      store.insights.current = insights;
      store.findingRows[0] = finding;
      store.markerRows[0] = marker;
    }),
    call("POST", `/reports/${id}/translation`),
  ]);

  const [names, sentences] = edge.create.mock.calls[0]![0].messages[0].content;
  expect(names.text).toContain("TSH");
  expect(names.text).not.toContain("Ferritin");
  expect(sentences.text).not.toContain("Ferritin");
  for (const text of Object.keys(hindiText)) expect(sentences.text).toContain(text);
  expect(await response.json()).toEqual({ status: "done" });
  expect(edge.create).toHaveBeenCalledTimes(1);
  expect(store.insights.current).toMatchObject({ translations: { hi: { text: hindiText } } });
});

test("parallel Hindi requests for one report call Claude once", async () => {
  const id = await doneReport();
  edge.create.mockResolvedValue(hindiResponse);
  const responses = await Promise.all([
    call("POST", `/reports/${id}/translation`),
    call("POST", `/reports/${id}/translation`),
  ]);

  for (const response of responses) expect(await response.json()).toEqual({ status: "done" });
  expect(edge.create).toHaveBeenCalledTimes(1);
});

test("translating a report calls Claude once, stores the Hindi text and its tokens, and a second call reuses it", async () => {
  const id = await doneReport();
  edge.create.mockResolvedValueOnce(hindiResponse);

  const first = await call("POST", `/reports/${id}/translation`);
  expect(await first.json()).toEqual({ status: "done" });
  const second = await call("POST", `/reports/${id}/translation`);
  expect(await second.json()).toEqual({ status: "done" });
  expect(edge.create).toHaveBeenCalledTimes(1);
  expect(edge.insertLostUsage).toHaveBeenCalledOnce();
  expect(edge.insertLostUsage).toHaveBeenCalledWith(
    "alice",
    expect.objectContaining({ inputTokens: 900, outputTokens: 400 }),
    id,
  );
  expect(store.insights.usage).toMatchObject({ inputTokens: 900, outputTokens: 400 });

  const detail = await readJson(`/reports/${id}`, "hi");
  expect(detail.findings[0]?.title).toBe("TSH 12 जोखिम स्थिति में है");
});

test("translating an unfinished report returns 409", async () => {
  const { body } = await create([pdf]);
  expect((await call("POST", `/reports/${body.id}/translation`)).status).toBe(409);
});

test.each([
  ["eGFR (CKD-EPI 2021)", "CKD-EPI 2021"],
  ["eGFR CKD EPI 2009", "CKD-EPI 2009"],
  ["eGFR (CKD-EPI)", "CKD-EPI"],
  ["eGFR by MDRD", "MDRD"],
  ["Creatinine clearance (Cockcroft-Gault)", "Cockcroft-Gault"],
  ["eGFR", null],
])("the printed name %j names the eGFR equation %j", (rawName, equation) => {
  expect(egfrEquation(rawName)).toBe(equation);
});

test("report detail and list translate a stored failure only for Hindi reads", async () => {
  const { body } = await create([pdf]);
  const report = store.reports.find((row) => row.id === body.id);
  if (!report) throw new Error("Missing report");
  report.status = "failed";
  report.error = "We could not read this report. Try again in a few minutes.";
  const error = "हम यह रिपोर्ट पढ़ नहीं सके। कुछ मिनट बाद फिर से कोशिश करें।";
  const path = `/reports/${body.id}`;
  expect(await (await read(path, "hi")).json()).toMatchObject({ error });
  const page = await read(`/reports?profileId=${aliceProfile}`, "hi");
  expect(await page.json()).toMatchObject({ items: [{ error }] });
  const uploaded = await app.request(`${path}/uploaded`, {
    method: "POST",
    headers: { "Accept-Language": "hi" },
  });
  expect(await uploaded.json()).toMatchObject({ error });
  expect(await (await read(path)).json()).toMatchObject({ error: report.error });
});

test("a clear resolved quote leaves no card, question or headline on report detail", async () => {
  const { body } = await create([pdf]);
  store.reports.find((r) => r.id === body.id)!.status = "done";
  const line = "The mass has resolved.";
  const study = {
    id: "scan",
    kind: "ultrasound",
    impressionText: line,
    measurements: [],
    pageIndex: 0,
    adequacy: "Inadequate" as string | null,
  };
  store.studyRows.push(study);
  store.findingRows.push({
    kind: "study_alert",
    severity: "risk",
    title: 'Your ultrasound report says: "The mass has resolved."',
    body: "Old body.",
    citedKeys: [],
    citedStudyIds: ["scan"],
  });
  const text = "Ask your doctor about a line in your ultrasound report.";
  store.insights.current = {
    patterns: [],
    doctorQuestions: [
      'My ultrasound report says: "The mass has resolved." What does this line mean for me?',
      "Other?",
    ],
    narrative: { sections: [{ heading: "The headline", sentences: [{ text, markerKeys: [] }] }] },
  };
  const path = `/reports/${body.id}`;
  expect(await readJson(path)).toMatchObject({
    findings: [
      {
        body: "Your ultrasound report prints this line. Ask your doctor about this line of the report.",
      },
    ],
    narrative: { sections: [{ sentences: [{ text }] }] },
  });
  study.adequacy = null;
  expect(await readJson(path)).toMatchObject({
    findings: [],
    settled: [],
    doctorQuestions: ["Other?"],
    narrative: { sections: [{ sentences: [] }] },
  });
});

test("translation removes only the exact question of a retired alert", async () => {
  const id = await doneReport();
  const impression = "The mass has resolved";
  const study = { id: "scan", kind: "ultrasound", impression, measurements: [] };
  const ct = { ...study, id: "ct", kind: "ct", impression: "The mass has resolved, new nodule." };
  store.visits.set(id, { date: "2025-03-01", markers: [], studies: [study, ct] });
  const alert = {
    kind: "study_alert",
    severity: "risk",
    title: 'Your ultrasound report says: "The mass has resolved"',
    body: "Old body.",
    citedKeys: [],
    citedStudyIds: ["scan"],
  };
  store.findingRows.push(alert, {
    ...alert,
    title: 'Your CT scan report says: "The mass has resolved, new nodule."',
    body: "Ask your doctor about this line of the report.",
    citedStudyIds: ["ct"],
  });
  const retired =
    'My ultrasound report says: "The mass has resolved" What does this line mean for me?';
  const keep =
    'My CT scan report says: "The mass has resolved, new nodule." What does this line mean for me?';
  store.insights.current = { ...store.insights.current, doctorQuestions: [retired, keep] };
  const translated = structuredClone(hindiResponse);
  translated.content[0]!.input.items.splice(
    3,
    1,
    { n: 4, text: 'आपकी CT स्कैन रिपोर्ट में लिखा है: "गांठ ठीक हो गई है, नई छोटी गांठ।"' },
    { n: 5, text: "रिपोर्ट की इस पंक्ति के बारे में अपने डॉक्टर से पूछें।" },
    {
      n: 6,
      text: 'मेरी CT स्कैन रिपोर्ट में लिखा है: "गांठ ठीक हो गई है, नई छोटी गांठ।" इसका क्या मतलब है?',
    },
  );
  edge.create.mockResolvedValueOnce(translated);
  const response = await call("POST", `/reports/${id}/translation`);
  expect(await response.json()).toEqual({ status: "done" });
  const english = edge.create.mock.calls[0]![0].messages[0].content[1].text;
  expect(english).not.toContain(alert.title);
  expect(english).not.toContain(retired);
  expect(english).toContain(keep);
});

test("a page limit failure requires a new upload in either language", async () => {
  const { body } = await create([pdf]);
  const report = store.reports.find((row) => row.id === body.id);
  if (!report) throw new Error("Missing report");
  report.status = "failed";
  report.error = "This report has more than 100 pages. Upload 100 pages or fewer.";
  const path = `/reports/${body.id}`;
  expect(await (await read(path)).json()).toMatchObject({ canRetry: false });
  expect(await (await read(path, "hi")).json()).toMatchObject({
    canRetry: false,
    error: "इस रिपोर्ट में 100 से ज़्यादा पेज हैं। 100 या उससे कम पेज अपलोड करें।",
  });
});

test("report detail hides the calibrated range of a flagged reading", async () => {
  const { body } = await create([pdf]);
  store.reports.find((report) => report.id === body.id)!.status = "done";
  store.markerRows.push(
    stored({ markerKey: "ferritin", value: 80, unit: "ng/mL", calibratedHigh: 300 }),
  );
  const detail = await (await call("GET", `/reports/${body.id}`)).json();
  expect(detail).toMatchObject({
    categories: [{ key: "iron", markers: [{ status: "unknown", calibratedRange: null }] }],
  });
});

test.each([
  {
    scenario: "a zero repeat that supplies the missing unit",
    markerKey: "creatinine",
    value: 0,
    printedValue: 0,
    unit: "mg/dL",
    printedUnit: null,
    labRangeLow: 104,
    labRangeHigh: 59,
    expected: null,
  },
  {
    scenario: "a zero value with converted units",
    markerKey: "basophils_abs",
    value: 0,
    printedValue: 0,
    unit: "10^3/µL",
    printedUnit: "cells/µL",
    labRangeLow: 0.1,
    labRangeHigh: 0,
    expected: null,
  },
  {
    scenario: "a converted creatinine value",
    markerKey: "creatinine",
    value: 1,
    printedValue: 88.4,
    unit: "mg/dL",
    printedUnit: "umol/L",
    labRangeLow: 1.18,
    labRangeHigh: 0.67,
    expected: null,
  },
  {
    scenario: "a matching value and unit",
    markerKey: "ferritin",
    value: 20,
    printedValue: 20,
    unit: "ng/mL",
    printedUnit: "ng/mL",
    labRangeLow: 30,
    labRangeHigh: 13,
    expected: { low: 30, high: 13, unit: "ng/mL" },
  },
  {
    scenario: "a repeat with a different value in the same unit",
    markerKey: "ferritin",
    value: 5,
    printedValue: 20,
    unit: "ng/mL",
    printedUnit: "ng/mL",
    labRangeLow: 30,
    labRangeHigh: 13,
    expected: null,
  },
])("the marker page reports reversed bounds for $scenario", async ({ expected, ...row }) => {
  const { body } = await create([pdf]);
  const report = store.reports.find((r) => r.id === body.id);
  if (report) report.status = "done";
  store.markerRows.push(stored(row));
  const res = await call("GET", `/reports/${body.id}/markers/${row.markerKey}`);
  expect(await res.json()).toMatchObject({
    marker: {
      status: "unknown",
      labRange: null,
      unreadLabRange: { printed: expected },
    },
  });
});

async function printedMarkerDetail(sex: "other" | "male", input: EngineValue) {
  const { body } = await create([pdf]);
  store.reports.find((report) => report.id === body.id)!.status = "done";
  const result = runEngine({
    profile: { ageYears: 35, sex, ancestry: "unknown" },
    values: [input],
  }).markers[0]!;
  store.markerRows.push(
    stored({
      markerKey: result.markerKey,
      rawName: input.rawName,
      value: result.value,
      unit: result.unit,
      printedValue: input.value,
      printedUnit: input.unit,
      labRangeLow: result.labRange?.low ?? null,
      labRangeHigh: result.labRange?.high ?? null,
      status: result.status === "unknown" ? null : result.status,
      calibratedLow: result.calibrated?.optimalLow ?? null,
      calibratedHigh: result.calibrated?.optimalHigh ?? null,
    }),
  );
  const res = await call("GET", `/reports/${body.id}/markers/${result.markerKey}`);
  return res.json();
}

test.each([
  { rawName: "Hb", value: 14, unit: "gm%", labLow: 13, labHigh: 17 },
  { rawName: "ESR", value: 10, unit: "mm/h", labLow: 0, labHigh: 15 },
])("unflagged $rawName in $unit shows could not check when sex is unset", async (row) => {
  const detail = await printedMarkerDetail("other", row);
  expect(detail).toMatchObject({
    marker: { status: "unknown", calibratedRange: null, unit: row.unit, value: row.value },
    scoredUnknown: false,
  });
  expect(detail).not.toHaveProperty("marker.withheld");
});

test("flagged Hb in gm% keeps the lab flag explanation when the ranges match", async () => {
  const detail = await printedMarkerDetail("male", {
    rawName: "Hb",
    value: 14,
    unit: "gm%",
    labLow: 13,
    labHigh: 16.5,
    flag: "abnormal",
  });
  expect(detail).toMatchObject({
    marker: { status: "unknown", calibratedRange: null, withheld: true, unit: "gm%", value: 14 },
    scoredUnknown: false,
  });
});

test("report detail does not attribute lab-only printed Hb bounds to a flag", async () => {
  await printedMarkerDetail("other", {
    rawName: "Hb",
    value: 14,
    unit: "gm%",
    labLow: 13,
    labHigh: 17,
  });
  const detail = (await (await call("GET", `/reports/${store.reports[0]!.id}`)).json()) as Detail;
  const marker = detail.categories[0]?.markers[0];
  expect(marker).toMatchObject({
    markerKey: "hemoglobin",
    status: "unknown",
    calibratedRange: null,
  });
  expect(marker).not.toHaveProperty("withheld");
});

test.each([
  ["/cu.mm", 6000, false],
  ["x10^3/µL", 6, false],
  ["/cumm", 6000, true],
] as const)(
  "the WBC flag explanation depends on the printed unit %s when the lab range is missing",
  async (printedUnit, printedValue, withheld) => {
    const { body } = await create([pdf]);
    store.reports.find((report) => report.id === body.id)!.status = "done";
    store.markerRows.push(
      stored({
        markerKey: "wbc_count",
        value: 6,
        unit: "10^3/µL",
        printedUnit,
        printedValue,
        calibratedLow: 4,
        calibratedHigh: 10,
      }),
    );
    const res = await call("GET", `/reports/${body.id}/markers/wbc_count`);
    const detail = await res.json();
    expect(detail).toMatchObject({ marker: { status: "unknown", calibratedRange: null } });
    if (withheld) expect(detail).toHaveProperty("marker.withheld", true);
    else expect(detail).not.toHaveProperty("marker.withheld");
  },
);

test("a held neutrophil row suppresses the flag explanation only for its own family", async () => {
  const { body } = await create([pdf]);
  store.reports.find((report) => report.id === body.id)!.status = "done";
  const count = { unit: "10^3/µL", printedUnit: "/cumm", calibratedLow: 2, calibratedHigh: 7 };
  store.markerRows.push(
    stored({ ...count, markerKey: "neutrophils_abs", value: 4.2, printedValue: 4200 }),
    stored({
      markerKey: "neutrophils_pct",
      value: 7500,
      unit: "/cu.mm",
      printedUnit: "/cu.mm",
      printedValue: 7500,
    }),
    stored({ ...count, markerKey: "lymphocytes_abs", value: 2.5, printedValue: 2500 }),
  );
  const path = `/reports/${body.id}/markers`;
  const detail = await (await call("GET", `${path}/neutrophils_abs`)).json();
  expect(detail).toMatchObject({ marker: { status: "unknown", calibratedRange: null } });
  expect(detail).not.toHaveProperty("marker.withheld");
  expect(await (await call("GET", `${path}/lymphocytes_abs`)).json()).toMatchObject({
    marker: { status: "unknown", withheld: true },
  });
});

test("a withheld ferritin reading shows its history without a range", async () => {
  const { body } = await create([pdf]);
  store.reports.find((report) => report.id === body.id)!.status = "done";
  const ferritin = { markerKey: "ferritin", unit: "ng/mL", value: 80, status: null };
  store.markerRows.push(stored({ ...ferritin, calibratedHigh: 300 }));
  store.historyRows.push({
    ...ferritin,
    reportId: body.id,
    collectedAt: "2026-03-01",
    createdAt: new Date("2026-03-02"),
  });
  const res = await call("GET", `/reports/${body.id}/markers/ferritin`);
  expect(await res.json()).toMatchObject({
    marker: { status: "unknown", withheld: true, calibratedRange: null },
    history: [{ value: 80, status: "unknown" }],
    watchRange: null,
  });
});

test("stored inflammation copy reflects withheld ferritin in both languages", async () => {
  const { body } = await create([pdf]);
  store.reports.find((report) => report.id === body.id)!.status = "done";
  store.markerRows.push(stored({ markerKey: "ferritin", value: 80, calibratedLow: 45 }));
  store.insights.current = {
    patterns: [
      {
        key: "anaemia_of_inflammation",
        whatItSuggests: "Ferritin is not low.",
        matched: [],
      },
    ],
  };
  const path = `/reports/${body.id}`;
  expect(await (await read(path)).json()).toMatchObject({
    patterns: [{ whatItSuggests: expect.stringContaining("MediWise could not check ferritin.") }],
  });
  expect(await (await read(path, "hi")).json()).toMatchObject({
    patterns: [{ whatItSuggests: expect.stringContaining("MediWise Ferritin की जाँच नहीं कर सका।") }],
  });
});

test("stored thyroid copy reflects a withheld free T4 in both languages", async () => {
  const { body } = await create([pdf]);
  store.reports.find((report) => report.id === body.id)!.status = "done";
  store.markerRows.push(stored({ markerKey: "free_t4", value: 1.2, calibratedLow: 0.9 }));
  store.insights.current = {
    patterns: [
      {
        key: "subclinical_hypothyroidism",
        whatItSuggests: "Free T4 is still in range.",
        matched: [],
      },
    ],
    doctorQuestions: [
      "My TSH is high but my free T4 is in range. Should we retest in 8 to 12 weeks?",
    ],
  };
  const path = `/reports/${body.id}`;
  expect(await (await read(path)).json()).toMatchObject({
    patterns: [{ whatItSuggests: expect.stringContaining("MediWise could not check free T4.") }],
    doctorQuestions: ["My TSH is high. Should we retest in 8 to 12 weeks?"],
  });
  expect(await (await read(path, "hi")).json()).toMatchObject({
    patterns: [{ whatItSuggests: expect.stringContaining("MediWise free T4 की जाँच नहीं कर सका।") }],
  });
});

test("printed units preserve urgency and exclude unchecked ESR from the score", async () => {
  const id = await doneReport();
  store.markerRows.push(
    stored({ markerKey: "hemoglobin", value: 5, unit: "gm%", status: "risk" }),
    stored({ markerKey: "esr", value: 12, unit: "mm/h", labRangeLow: 20, labRangeHigh: 1 }),
  );
  expect(await (await read(`/reports/${id}/markers/hemoglobin`)).json()).toMatchObject({
    urgent: true,
  });
  expect(await (await read(`/reports/${id}/markers/esr`)).json()).toMatchObject({
    scoredUnknown: false,
    urgent: false,
  });
});

test("the marker page explains the unreadable range penalty only in a scored mean", async () => {
  const { body } = await create([pdf]);
  const report = store.reports.find((r) => r.id === body.id);
  if (report) report.status = "done";
  const path = `/reports/${body.id}/markers`;
  const unread = { markerKey: "ferritin", value: 20, labRangeLow: 30, labRangeHigh: 13 };
  store.markerRows.push(stored({ ...unread, unit: "ng/mL" }));
  expect(await (await read(`${path}/ferritin`)).json()).toMatchObject({ scoredUnknown: false });
  store.markerRows.push(
    stored({ markerKey: "hemoglobin", value: 5, unit: "g/dL", status: "risk" }),
  );
  for (const key of ["hemoglobin", "ferritin"]) {
    expect(await (await read(`${path}/${key}`)).json()).toMatchObject({
      scoredUnknown: key === "ferritin",
      urgent: key === "hemoglobin",
    });
  }
  store.markerRows[0] = stored({ ...unread, unit: "ng/mL", calibratedHigh: 300 });
  expect(await (await read(`${path}/ferritin`)).json()).toMatchObject({
    scoredUnknown: false,
    marker: { status: "unknown", calibratedRange: null, withheld: true },
  });
  store.markerRows[0] = stored({ ...unread, unit: "cups" });
  expect(await (await read(`${path}/ferritin`)).json()).toMatchObject({ scoredUnknown: false });
  expect(await (await read(`/reports/${body.id}`, "hi")).json()).toMatchObject({
    header: { formula: expect.stringContaining("20 अंक") },
  });
});

test("the report shows both dimensions of an older scan in the stored unit", async () => {
  const id = await doneReport();
  const row = { key: "spleen_length", value: 13, valueText: "130 x 50", unit: "cm" };
  const study = { id: "s1", kind: "ultrasound", pageIndex: 0, measurements: [row] };
  store.studyRows.push(study);
  expect(await readJson(`/reports/${id}`)).toMatchObject({
    studies: [{ measurements: [{ ...row, valueText: "13 x 5" }] }],
  });
  expect(row.valueText).toBe("130 x 50");
});

test("a withheld calculation shows its history without a range", async () => {
  const { body } = await create([pdf]);
  store.reports.find((report) => report.id === body.id)!.status = "done";
  const ratio = { markerKey: "tg_hdl_ratio", unit: "ratio", value: 1.5, status: null };
  store.markerRows.push(stored({ ...ratio, derived: true, calibratedHigh: 2 }));
  store.historyRows.push({
    ...ratio,
    reportId: body.id,
    collectedAt: "2026-03-01",
    createdAt: new Date("2026-03-02"),
  });
  const res = await call("GET", `/reports/${body.id}/markers/tg_hdl_ratio`);
  expect(await res.json()).toMatchObject({
    marker: { status: "unknown", withheld: true, calibratedRange: null },
    history: [{ value: 1.5, status: "unknown" }],
    watchRange: null,
  });
});
