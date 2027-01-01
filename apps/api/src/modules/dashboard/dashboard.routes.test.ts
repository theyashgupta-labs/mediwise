import { Hono } from "hono";
import { testClient } from "hono/testing";
import { beforeEach, expect, test, vi } from "vitest";
import { handleError } from "../../common/problem.js";
import type { AuthEnv } from "../../middleware/auth.js";
import { dashboardRoutes } from "./dashboard.routes.js";

const profileId = vi.hoisted(() => "5f0c6a8e-6c1a-4a39-9c43-2c1f7c3e2a10");
const store = vi.hoisted(() => {
  type Report = {
    id: string;
    status: string;
    canRetry: boolean;
    error: string | null;
    labName: string | null;
    collectedAt: string | null;
    date: string;
    score: number | null;
    tier: string | null;
    coverage: number | null;
    mappedCount: number;
    verdict?: string | null;
  };
  type Marker = {
    markerKey: string | null;
    rawName: string;
    value: number | null;
    unit: string | null;
    status: "optimal" | "watch" | "risk";
    calibratedLow: number | null;
    calibratedHigh: number | null;
  };
  type FamilyRow = {
    profileId: string;
    name: string;
    relation: "self" | "parent" | "child";
    reportId: string | null;
    date: string | null;
    uploadedAt: Date | null;
    score: number | null;
    tier: string | null;
  };
  type HistoryRow = Omit<Marker, "markerKey" | "status"> & {
    markerKey: string;
    status: Marker["status"] | null;
    studyId?: string;
    performedAt?: string | null;
  };
  const historyRows = new Map<string, HistoryRow[]>();
  const reports: Report[] = [];
  const markers = new Map<string, Marker[]>();
  const alerts = new Map<string, string[]>();
  const family: FamilyRow[] = [];
  const owned = (owner: string, id: string) => owner === "alice" && id === profileId;
  const newestFirst = () => [...reports].sort((a, b) => b.date.localeCompare(a.date));
  return {
    reports,
    markers,
    historyRows,
    alerts,
    family,
    profilesRepo: {
      findProfileById: async (owner: string, id: string) =>
        owned(owner, id) ? { id, isSelf: true } : undefined,
    },
    repo: {
      listRecentReports: async (owner: string, id: string, limit: number) =>
        owned(owner, id)
          ? newestFirst()
              .slice(0, limit)
              .map((report) => {
                const recent = { ...report };
                delete recent.verdict;
                return recent;
              })
          : [],
      listLatestDoneReports: async (owner: string, id: string, limit: number) =>
        owned(owner, id)
          ? newestFirst()
              .filter((report) => report.status === "done")
              .slice(0, limit)
          : [],
      countReportsInProgress: async (owner: string, id: string) =>
        owned(owner, id)
          ? reports.filter((report) => ["queued", "processing", "paused"].includes(report.status))
              .length
          : 0,
      listAssessedMarkers: async (reportId: string) => markers.get(reportId) ?? [],
      listMarkerHistory: async (owner: string, id: string) =>
        owned(owner, id)
          ? newestFirst()
              .toReversed()
              .filter((report) => report.status === "done")
              .flatMap((report) => {
                const history = historyRows.get(report.id);
                if (history) {
                  return history.map((row) => ({
                    reportId: report.id,
                    date: report.date,
                    ...row,
                  }));
                }
                return (markers.get(report.id) ?? []).flatMap(({ markerKey, ...row }) =>
                  markerKey ? [{ reportId: report.id, date: report.date, markerKey, ...row }] : [],
                );
              })
          : [],
      listAlertFindings: async (owner: string, id: string) =>
        owned(owner, id)
          ? newestFirst()
              .toReversed()
              .flatMap((report) =>
                (alerts.get(report.id) ?? []).map((title, index) => ({
                  reportId: report.id,
                  date: report.date,
                  kind: "study_alert" as const,
                  title,
                  citedKeys: [],
                  citedStudyIds: [`${report.id}-study-${index}`],
                })),
              )
          : [],
      listLatestAssessedByMarker: async (owner: string, id: string) => {
        if (!owned(owner, id)) return [];
        const worst = { risk: 0, watch: 1, optimal: 2 };
        const rows = newestFirst()
          .filter((report) => report.status === "done" && report.collectedAt)
          .flatMap((report) =>
            (markers.get(report.id) ?? [])
              .toSorted((a, b) => worst[a.status] - worst[b.status])
              .map((row) => ({ ...row, collectedAt: report.collectedAt })),
          );
        return rows.filter(
          (row, i) => rows.findIndex((other) => other.markerKey === row.markerKey) === i,
        );
      },
      listFamilyDoneReports: async (owner: string) => (owner === "alice" ? family : []),
      countRiskMarkers: async (reportIds: string[]) =>
        reportIds.flatMap((reportId) => {
          const total = (markers.get(reportId) ?? []).filter((m) => m.status === "risk").length;
          return total > 0 ? [{ reportId, total }] : [];
        }),
    },
  };
});

const findings = vi.hoisted(() => new Map<string, { title: string }[]>());
const claude = vi.hoisted(() => ({
  create: vi.fn(() => {
    throw new Error("Home must not call Claude");
  }),
}));

vi.mock("../links/links.repo.js", () => ({
  listDatedReports: async () => [],
  listProfileLinks: async () => [],
}));
vi.mock("./dashboard.repo.js", () => store.repo);
vi.mock("../findings/findings.repo.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../findings/findings.repo.js")>()),
  listFindings: async (reportId: string) => findings.get(reportId) ?? [],
  findVisits: async () => new Map(),
}));
vi.mock("../profiles/profiles.repo.js", () => store.profilesRepo);
vi.mock("../../lib/anthropic.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../lib/anthropic.js")>()),
  anthropic: { messages: { create: claude.create } },
}));

const app = new Hono<AuthEnv>()
  .use(async (c, next) => {
    c.set("userId", c.req.header("x-user") ?? "alice");
    await next();
  })
  .route("/dashboard", dashboardRoutes);
app.onError(handleError);

function done(id: string, date: string, score: number) {
  return {
    id,
    status: "done",
    canRetry: true,
    error: null,
    labName: "Lab",
    collectedAt: date,
    date,
    score,
    tier: "gold",
    coverage: 90,
    mappedCount: 40,
  };
}

function glucoseOnly(id: string, date: string) {
  return { ...done(id, date, 50), coverage: 6, mappedCount: 1 };
}

function marker(markerKey: string, value: number, status: "optimal" | "watch" | "risk") {
  return {
    markerKey,
    rawName: markerKey,
    value,
    unit: "x",
    status,
    calibratedLow: 10,
    calibratedHigh: 20,
  };
}

const client = testClient(app);

async function dashboard(user = "alice", locale = "en") {
  return client.dashboard.$get(
    { query: { profileId } },
    { headers: { "x-user": user, "accept-language": locale } },
  );
}

async function body(locale = "en") {
  const res = await dashboard("alice", locale);
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

beforeEach(() => {
  findings.clear();
  store.reports.length = 0;
  store.family.length = 0;
  store.markers.clear();
  store.historyRows.clear();
  store.alerts.clear();
});

test("Home names lab ECG readings in attention, suggestions, move first and newer reports", async () => {
  store.reports.push(done("panel", "2026-10-10", 80), {
    ...done("small", "2026-10-11", 50),
    mappedCount: 1,
  });
  store.markers.set("panel", [
    {
      ...marker("qtc_interval", 520, "risk"),
      unit: "ms",
      calibratedLow: null,
      calibratedHigh: 449,
    },
  ]);
  store.markers.set("small", [
    {
      ...marker("heart_rate", 75, "optimal"),
      unit: "bpm",
      calibratedLow: 60,
      calibratedHigh: 100,
    },
  ]);

  const page = await body();
  expect(page.attention).toMatchObject([{ name: "QTc interval", precision: 0 }]);
  expect(page.suggestions).toMatchObject([{ markers: [{ name: "QTc interval" }] }]);
  expect(page.moveFirst).toMatchObject([{ name: "QTc interval", description: expect.any(String) }]);
  expect(page.newSince).toMatchObject([{ markers: [{ name: "Heart rate on the ECG" }] }]);
});

test("dashboard status counts only queued, processing and paused reports", async () => {
  store.reports.push(
    done("d", "2026-10-10", 80),
    { ...done("f", "2026-10-11", 0), status: "failed", score: null },
    { ...done("q", "2026-10-12", 0), status: "queued", score: null },
    { ...done("p", "2026-10-12", 0), status: "processing", score: null },
    { ...done("paused", "2026-10-12", 0), status: "paused", score: null },
  );
  const res = await app.request(`/dashboard/status?profileId=${profileId}`);
  expect(res.status).toBe(200);
  expect(await res.json()).toEqual({ processingCount: 3 });
});

test("dashboard status returns a 404 problem for another user's profile", async () => {
  const res = await app.request(`/dashboard/status?profileId=${profileId}`, {
    headers: { "x-user": "mallory" },
  });
  expect(res.status).toBe(404);
  expect(res.headers.get("content-type")).toContain("application/problem+json");
  expect(await res.json()).toMatchObject({ status: 404, title: "We could not find this profile" });
});

test("dashboard status requires a profile id", async () => {
  expect((await app.request("/dashboard/status")).status).toBe(400);
});

test("a profile with no reports gets an empty dashboard", async () => {
  const res = await dashboard();
  expect(res.status).toBe(200);
  expect(await res.json()).toEqual({
    latest: null,
    latestUnchecked: false,
    newSince: [],
    moveFirst: [],
    attention: [],
    suggestions: [],
    patterns: [],
    retests: [],
    newestFinding: null,
    recent: [],
    processingCount: 0,
  });
});

test.each([
  ["1 of 1 markers sit in your calibrated ranges. We could not check 1 study page.", true],
  ["We could not check 12 study pages.", true],
  ["We could not check 1 page.", true],
  ["We could not check any marker on this report against a calibrated range.", true],
  ["Markers that we could not check: 1.", false],
  ["Ask your doctor about each other value outside its calibrated range.", false],
  ["All 1 markers sit in your calibrated ranges. Nothing needs to move first.", false],
  [null, false],
] as const)("Home flags the newest done verdict %j", async (verdict, expected) => {
  store.reports.push(
    { ...done("panel", "2026-10-10", 80), verdict: null },
    { ...glucoseOnly("newest", "2026-10-11"), verdict },
    { ...done("pending", "2026-10-12", 0), status: "processing" },
  );
  const page = await body();
  expect(page).toMatchObject({ latest: { id: "panel" }, latestUnchecked: expected });
  const json = JSON.stringify(page);
  expect(json).not.toContain('"verdict"');
  if (verdict) expect(json).not.toContain(verdict);
});

test.each(["older", "panel", "middle"])(
  "Home flags unchecked pages in the %s report under a clean newer report",
  async (unchecked) => {
    const warning = "We could not check 2 study pages.";
    const clear = "All 1 markers sit in your calibrated ranges. Nothing needs to move first.";
    store.reports.push(
      { ...done("older", "2026-10-09", 80), verdict: unchecked === "older" ? warning : clear },
      { ...done("panel", "2026-10-10", 80), verdict: unchecked === "panel" ? warning : clear },
      { ...glucoseOnly("middle", "2026-10-11"), verdict: unchecked === "middle" ? warning : clear },
      { ...glucoseOnly("newest", "2026-10-12"), verdict: clear },
    );
    const page = await body();
    expect(page).toMatchObject({ latest: { id: "panel" }, latestUnchecked: true });
    expect(JSON.stringify(page)).not.toContain(warning);
  },
);

test("the newest finding is the top open finding of the newest report that has one", async () => {
  store.reports.push(
    done("full", "2026-09-15", 80),
    glucoseOnly("week-1", "2026-09-22"),
    glucoseOnly("week-2", "2026-09-29"),
  );
  findings.set("full", [{ title: "HbA1c is in the risk range" }, { title: "LDL is high" }]);
  expect((await body()).newestFinding).toEqual({
    reportId: "full",
    title: "HbA1c is in the risk range",
  });

  findings.set("week-2", [{ title: "Fasting glucose is up" }]);
  expect((await body()).newestFinding).toEqual({
    reportId: "week-2",
    title: "Fasting glucose is up",
  });
});

test("reports with no finding give no newest finding", async () => {
  store.reports.push(done("full", "2026-09-15", 80));
  expect((await body()).newestFinding).toBeNull();
});

test("the latest done report carries its counts and the score change since the previous one", async () => {
  store.reports.push(done("old", "2026-03-12", 70), done("new", "2026-09-01", 74));
  store.markers.set("new", [
    marker("glucose", 15, "optimal"),
    marker("ldl", 22, "watch"),
    marker("hba1c", 40, "risk"),
  ]);
  const data = await body();
  expect(data.latest).toMatchObject({
    id: "new",
    date: "2026-09-01",
    score: 74,
    counts: { optimal: 1, watch: 1, risk: 1 },
    deltaSincePrevious: { score: 4, since: "2026-03-12" },
  });
  expect(data.recent.map((report) => report.id)).toEqual(["new", "old"]);
});

test("the score change skips a narrow report and compares with the previous full panel", async () => {
  store.reports.push(
    done("full", "2026-08-04", 70),
    glucoseOnly("glucose-only", "2026-09-29"),
    done("new", "2026-10-06", 74),
  );
  const data = await body();
  expect(data.latest?.deltaSincePrevious).toEqual({ score: 4, since: "2026-08-04" });
});

test("a narrow report on the same score scale is not compared with a full panel", async () => {
  store.reports.push(
    done("full", "2026-08-04", 70),
    { ...done("narrow", "2026-09-29", 90), mappedCount: 9 },
    done("new", "2026-10-06", 74),
  );
  const data = await body();
  expect(data.latest?.deltaSincePrevious).toEqual({ score: 4, since: "2026-08-04" });
});

test("narrow reports with no full panel compare with each other", async () => {
  store.reports.push(glucoseOnly("week-1", "2026-09-22"), {
    ...glucoseOnly("week-2", "2026-09-29"),
    score: 53,
  });
  const data = await body();
  expect(data.latest?.deltaSincePrevious).toEqual({ score: 3, since: "2026-09-22" });
});

test("a narrow report after a full panel leaves the full panel on top and lists itself as new since", async () => {
  store.reports.push(
    done("older", "2026-08-04", 76),
    done("full", "2026-09-15", 80),
    glucoseOnly("week-1", "2026-09-22"),
    glucoseOnly("week-2", "2026-09-29"),
  );
  store.markers.set("full", [marker("hba1c", 40, "risk"), marker("ldl", 15, "optimal")]);
  store.markers.set("week-1", [marker("glucose_fasting", 15, "optimal")]);
  store.markers.set("week-2", [marker("glucose_fasting", 30, "watch")]);
  const data = await body();
  expect(data.latest).toMatchObject({
    id: "full",
    score: 80,
    counts: { optimal: 1, watch: 0, risk: 1 },
    deltaSincePrevious: { score: 4, since: "2026-08-04" },
  });
  expect(data.moveFirst.map((row) => [row.reportId, row.markerKey])).toEqual([["full", "hba1c"]]);
  expect(data.newSince).toEqual([
    {
      id: "week-2",
      date: "2026-09-29",
      labName: "Lab",
      markers: [
        {
          markerKey: "glucose_fasting",
          name: expect.any(String),
          value: 30,
          unit: "x",
          status: "watch",
        },
      ],
    },
    expect.objectContaining({ id: "week-1", date: "2026-09-22" }),
  ]);
});

test("new since lists the three newest narrow reports", async () => {
  store.reports.push(
    done("full", "2026-09-01", 80),
    ...["2026-09-08", "2026-09-15", "2026-09-22", "2026-09-29"].map((date) =>
      glucoseOnly(date, date),
    ),
  );
  const data = await body();
  expect(data.newSince.map((report) => report.id)).toEqual([
    "2026-09-29",
    "2026-09-22",
    "2026-09-15",
  ]);
});

test("with no report of ten mapped markers the newest report leads", async () => {
  store.reports.push(glucoseOnly("week-1", "2026-09-22"), glucoseOnly("week-2", "2026-09-29"));
  const data = await body();
  expect(data.latest?.id).toBe("week-2");
  expect(data.newSince).toEqual([]);
});

test("a full panel after narrow reports leads with nothing new since", async () => {
  store.reports.push(glucoseOnly("week-1", "2026-09-22"), done("full", "2026-09-29", 80));
  const data = await body();
  expect(data.latest?.id).toBe("full");
  expect(data.newSince).toEqual([]);
});

test("a report one week after the last one gives a score change", async () => {
  store.reports.push(done("week-1", "2026-09-29", 71), done("week-2", "2026-10-06", 73));
  const data = await body();
  expect(data.latest?.deltaSincePrevious).toEqual({ score: 2, since: "2026-09-29" });
});

test("a second report from the same collection date is not the previous visit", async () => {
  store.reports.push(
    done("old", "2026-03-12", 70),
    done("new", "2026-09-01", 74),
    done("same-day", "2026-09-01", 72),
  );
  const data = await body();
  expect(data.latest?.deltaSincePrevious).toEqual({ score: 4, since: "2026-03-12" });
});

test("one done report has no score change", async () => {
  store.reports.push(done("only", "2026-09-01", 74));
  const data = await body();
  expect(data.latest?.deltaSincePrevious).toBeNull();
});

test("move first lists risk before watch, furthest from optimal first, three at most", async () => {
  store.reports.push(done("r", "2026-09-01", 60));
  store.markers.set("r", [
    marker("ldl", 30, "watch"),
    marker("tsh", 21, "risk"),
    marker("hba1c", 40, "risk"),
    marker("ferritin", 2, "watch"),
    marker("glucose", 15, "optimal"),
  ]);
  const data = await body();
  expect(data.moveFirst.map((row) => row.markerKey)).toEqual(["hba1c", "tsh", "ldl"]);
  expect(data.moveFirst[0]).toMatchObject({
    reportId: "r",
    name: "HbA1c",
    value: 40,
    status: "risk",
  });
  expect(data.moveFirst[0]?.description).toEqual(expect.any(String));
});

function banded(
  markerKey: string,
  value: number,
  status: "optimal" | "watch" | "risk",
  [calibratedLow, calibratedHigh]: [number | null, number | null],
) {
  return { ...marker(markerKey, value, status), calibratedLow, calibratedHigh };
}

test("Home ranks critical hemoglobin without a range first in its top three", async () => {
  store.reports.push(done("r", "2026-09-01", 60));
  store.markers.set("r", [
    marker("tsh", 30, "risk"),
    marker("hba1c", 40, "risk"),
    marker("ferritin", 2, "risk"),
    { ...banded("hemoglobin", 6, "risk", [null, null]), unit: "g/dL" },
  ]);
  const data = await body();
  expect(data.moveFirst.map((row) => row.markerKey)).toEqual(["hemoglobin", "hba1c", "tsh"]);
});

test("attention lists a worsening marker of the latest report and a risk marker measured only on an older one", async () => {
  store.reports.push(
    { ...done("older", "2026-08-04", 70), collectedAt: null },
    done("latest", "2026-09-15", 74),
  );
  store.markers.set("older", [
    banded("vitamin_b12", 450, "optimal", [300, null]),
    banded("tsh", 4.6, "watch", [0.45, 4.12]),
    marker("vitamin_d", 4, "risk"),
  ]);
  store.markers.set("latest", [
    banded("vitamin_b12", 280, "watch", [300, null]),
    banded("tsh", 5.8, "watch", [0.45, 4.12]),
    marker("hba1c", 40, "risk"),
    marker("ldl", 35, "risk"),
    marker("glucose_fasting", 30, "risk"),
    marker("ferritin", 22, "watch"),
  ]);
  store.alerts.set("older", ['Your ultrasound report says: "Grade II fatty liver."']);

  const data = await body();

  expect(data.attention.map((row) => [row.group, row.markerKey ?? row.title])).toEqual([
    ["risk", 'Your ultrasound report says: "Grade II fatty liver."'],
    ["risk", "hba1c"],
    ["risk", "ldl"],
    ["risk", "glucose_fasting"],
    ["risk", "vitamin_d"],
    ["worsening", "tsh"],
    ["worsening", "vitamin_b12"],
    ["watch", "ferritin"],
  ]);
  expect(data.attention.find((row) => row.markerKey === "vitamin_d")).toMatchObject({
    reportId: "older",
    date: "2026-08-04",
    name: "Vitamin D (25-OH)",
    uploaded: true,
    previous: null,
  });
  const worsening = data.attention.find((row) => row.markerKey === "vitamin_b12");
  expect(worsening).toMatchObject({
    reportId: "latest",
    date: "2026-09-15",
    value: 280,
    status: "watch",
    direction: "worsening",
    previous: { value: 450, date: "2026-08-04", uploaded: true },
  });
  expect(worsening).not.toHaveProperty("uploaded");
  expect(data.attention.find((row) => row.kind === "alert")).toMatchObject({
    reportId: "older",
    date: "2026-08-04",
    uploaded: true,
  });
});

test("a ratio the lab reported carries its catalog description", async () => {
  store.reports.push(done("r", "2026-09-01", 60));
  store.markers.set("r", [marker("tc_hdl_ratio", 30, "risk")]);
  const data = await body();
  expect(data.moveFirst[0]?.description).toEqual(expect.any(String));
});

test("retest dates come from the collection date and the status, soonest first", async () => {
  store.reports.push(done("r", "2025-02-01", 60));
  store.markers.set("r", [
    marker("urine_acr", 40, "watch"),
    marker("hba1c", 8, "risk"),
    marker("ldl", 30, "risk"),
    marker("glucose", 15, "optimal"),
  ]);
  const data = await body();
  expect(data.retests).toEqual([
    { markerKey: "hba1c", name: "HbA1c", dueOn: "2025-05-03", measuredOn: "2025-02-01" },
    {
      markerKey: "urine_acr",
      name: "Urine albumin to creatinine ratio",
      dueOn: "2026-01-31",
      measuredOn: "2025-02-01",
    },
  ]);
});

test("a marker printed twice keeps its soonest retest date", async () => {
  store.reports.push(done("r", "2025-02-01", 60));
  store.markers.set("r", [marker("hba1c", 6, "watch"), marker("hba1c", 8, "risk")]);
  const data = await body();
  expect(data.retests).toEqual([
    { markerKey: "hba1c", name: "HbA1c", dueOn: "2025-05-03", measuredOn: "2025-02-01" },
  ]);
});

test("a marker the latest report did not measure keeps the retest date of its last value", async () => {
  store.reports.push(done("full", "2026-08-04", 70), done("glucose-only", "2026-10-06", 74));
  store.markers.set("full", [marker("hba1c", 8, "risk")]);
  store.markers.set("glucose-only", [marker("glucose_fasting", 95, "optimal")]);
  const data = await body();
  expect(data.retests).toEqual([
    { markerKey: "hba1c", name: "HbA1c", dueOn: "2026-11-03", measuredOn: "2026-08-04" },
  ]);
});

test("a newer value of a marker replaces the retest date of the older one", async () => {
  store.reports.push(done("old", "2026-02-03", 70), done("new", "2026-10-06", 74));
  store.markers.set("old", [marker("hba1c", 8, "risk")]);
  store.markers.set("new", [marker("hba1c", 6, "watch")]);
  const data = await body();
  expect(data.retests).toEqual([
    { markerKey: "hba1c", name: "HbA1c", dueOn: "2027-10-05", measuredOn: "2026-10-06" },
  ]);
});

test("a report with no collection date gives no retest date", async () => {
  store.reports.push({ ...done("r", "2025-02-01", 60), collectedAt: null });
  store.markers.set("r", [marker("hba1c", 8, "risk")]);
  const data = await body();
  expect(data.retests).toEqual([]);
});

test("reports still being read are counted", async () => {
  store.reports.push(
    { ...done("q", "2026-10-12", 0), status: "queued", score: null },
    { ...done("p", "2026-10-12", 0), status: "processing", score: null },
  );
  const data = await body();
  expect(data.processingCount).toBe(2);
  expect(data.latest).toBeNull();
});

function b12History() {
  store.reports.push(done("old", "2026-03-01", 70), done("new", "2026-09-01", 72));
  store.markers.set("old", [
    { ...marker("homocysteine", 15, "risk"), unit: "µmol/L", calibratedLow: 5, calibratedHigh: 10 },
    {
      ...marker("vitamin_b12", 300, "watch"),
      unit: "pg/mL",
      calibratedLow: 400,
      calibratedHigh: 900,
    },
  ]);
  store.markers.set("new", [
    { ...marker("homocysteine", 20, "risk"), unit: "µmol/L", calibratedLow: 5, calibratedHigh: 10 },
  ]);
}

test("suggestions carry the disclaimer and the value and report of each marker behind them", async () => {
  b12History();
  const { suggestions } = await body();
  expect(suggestions.length).toBeGreaterThan(0);
  for (const suggestion of suggestions) {
    expect(suggestion.disclaimer).toMatch(/^MediWise is for information\./);
  }
  expect(suggestions.flatMap(({ markers }) => markers)).toContainEqual(
    expect.objectContaining({ markerKey: "homocysteine", value: 20, reportId: "new" }),
  );
  expect(suggestions.flatMap(({ markers }) => markers)).toContainEqual(
    expect.objectContaining({ markerKey: "vitamin_b12", value: 300, reportId: "old" }),
  );
});

test("patterns match on the latest value of each marker across reports and say how they changed", async () => {
  b12History();
  const { patterns } = await body();
  expect(patterns).toContainEqual(
    expect.objectContaining({
      key: "b12_deficiency",
      name: "B12 deficiency pattern",
      change: "worsening",
      matched: [
        expect.objectContaining({ markerKey: "homocysteine", value: 20, reportId: "new" }),
        expect.objectContaining({ markerKey: "vitamin_b12", value: 300, reportId: "old" }),
      ],
    }),
  );
});

function clearedPatternHistory(held: "earlier" | "later", only?: "ferritin") {
  const earlier = done("earlier", "2026-01-05", 70);
  const panel = done("panel", "2026-02-05", 60);
  const later = done("later", "2026-06-05", 80);
  store.reports.push(earlier, panel, later);
  const flagged = store.reports[held === "earlier" ? 0 : 2]!;
  flagged.verdict = "We could not check every value on this report.";

  const readings = (ferritin: number, b12: number) => [
    { ...banded("ferritin", ferritin, "optimal", [45, 300]), unit: "ng/mL" },
    { ...banded("vitamin_b12", b12, "optimal", [300, null]), unit: "pg/mL" },
  ];
  const first = readings(80, 350);
  const repeat = readings(90, 360);
  store.markers.set(panel.id, [
    { ...banded("hemoglobin", 11, "watch", [13, 17]), unit: "g/dL" },
    { ...banded("crp", 12, "risk", [0, 5]), unit: "mg/L" },
    { ...banded("homocysteine", 18, "risk", [5, 10]), unit: "µmol/L" },
    { ...banded("uric_acid", 9, "risk", [3, 6]), unit: "mg/dL" },
  ]);
  const latest = [
    { ...banded("hemoglobin", 14, "optimal", [13, 17]), unit: "g/dL" },
    { ...banded("crp", 1, "optimal", [0, 5]), unit: "mg/L" },
    { ...banded("homocysteine", 8, "optimal", [5, 10]), unit: "µmol/L" },
    { ...banded("uric_acid", 10, "risk", [3, 6]), unit: "mg/dL" },
  ];
  const checked = (row: { markerKey: string }) => only !== undefined && row.markerKey !== only;
  const readingsOnFlaggedReport = held === "earlier" ? first : repeat;
  const otherMarkers = held === "later" ? latest : [];
  if (held === "later") store.markers.set(earlier.id, first);
  else store.markers.set(later.id, [...latest, ...repeat]);
  store.markers.set(flagged.id, [...otherMarkers, ...readingsOnFlaggedReport.filter(checked)]);
  store.historyRows.set(flagged.id, [
    ...otherMarkers,
    ...readingsOnFlaggedReport.map((row) => (checked(row) ? row : { ...row, status: null })),
  ]);
  return flagged;
}

async function patternEvidence(locale: string) {
  const page = await body(locale);
  expect(page).toMatchObject({
    latestUnchecked: true,
    uncheckedCause: "value",
    patterns: [
      {
        key: "gout_risk",
        name: locale === "hi" ? "गाउट का जोखिम" : "Gout risk",
        description:
          locale === "hi" ? "यूरिक एसिड ऑप्टिमल रेंज से ऊपर।" : "Uric acid above the optimal range.",
        severity: "watch",
        change: "worsening",
        matched: [{ markerKey: "uric_acid", value: 10, unit: "mg/dL", reportId: "later" }],
      },
      {
        key: "b12_deficiency",
        name: locale === "hi" ? "B12 की कमी का पैटर्न" : "B12 deficiency pattern",
        severity: "risk",
        change: "cleared",
        matched: [
          { markerKey: "homocysteine", value: 18, unit: "µmol/L", reportId: "panel" },
          { markerKey: "vitamin_b12", value: 350, unit: "pg/mL", reportId: "earlier" },
        ],
      },
      {
        key: "anaemia_of_inflammation",
        name: locale === "hi" ? "सूजन से होने वाले एनीमिया का पैटर्न" : "Anaemia of inflammation pattern",
        severity: "risk",
        change: "cleared",
        matched: [
          { markerKey: "ferritin", value: 80, unit: "ng/mL", reportId: "earlier" },
          { markerKey: "hemoglobin", value: 11, unit: "g/dL", reportId: "panel" },
          { markerKey: "crp", value: 12, unit: "mg/L", reportId: "panel" },
        ],
      },
    ],
  });
  expect(JSON.stringify(page)).not.toContain("We could not check every value on this report.");
  return page.patterns;
}

function expectClearedB12(description: string, locale: string) {
  expect
    .soft(description)
    .toBe(
      locale === "hi"
        ? "ज़्यादा Homocysteine के साथ कम या रेंज के निचले छोर पर Vitamin B12।"
        : "High homocysteine with low or low-normal vitamin B12.",
    );
}

function expectClearedFerritin(description: string, locale: string, withheld: boolean) {
  if (withheld) {
    expect
      .soft(description)
      .toBe(
        locale === "hi"
          ? "कम हीमोग्लोबिन और ज़्यादा CRP। MediWise Ferritin की जाँच नहीं कर सका।"
          : "Low haemoglobin with high CRP. MediWise could not check ferritin.",
      );
    return;
  }
  expect
    .soft(description)
    .toBe(
      locale === "hi"
        ? "कम हीमोग्लोबिन और ज़्यादा CRP, जबकि Ferritin कम नहीं है।"
        : "Low haemoglobin with high CRP while ferritin is not low.",
    );
}

test.each(["en", "hi"])("only earlier ferritin needs a warning in %s", async (locale) => {
  clearedPatternHistory("earlier", "ferritin");
  const patterns = await patternEvidence(locale);
  expectClearedB12(patterns[1]!.description, locale);
  expectClearedFerritin(patterns[2]!.description, locale, true);
});

test.each(["en", "hi"])("later flags keep the checked earlier %s descriptions", async (locale) => {
  clearedPatternHistory("later");
  const patterns = await patternEvidence(locale);
  expectClearedB12(patterns[1]!.description, locale);
  expectClearedFerritin(patterns[2]!.description, locale, false);
});

test.each(["en", "hi"])("only unreadable ranges hide cleared %s patterns", async (locale) => {
  const earlier = clearedPatternHistory("earlier");
  const patterns = await patternEvidence(locale);
  earlier.verdict = "We could not check 1 page.";
  const page = await body(locale);
  expect(page.latestUnchecked).toBe(true);
  expect(page.uncheckedCause).toBeUndefined();
  expect(page.patterns).toEqual(patterns);

  for (const [verdict, cause] of [
    ["Lab ranges that we could not read: 1.", "range"],
    ["Lab ranges that we could not read: 1. We could not check 1 page.", "both"],
  ] as const) {
    earlier.verdict = verdict;
    const result = await body(locale);
    expect(result).toMatchObject({ latestUnchecked: true, uncheckedCause: cause });
    expect(result.patterns).toEqual([patterns[0]]);
  }
});

test("an unreadable lab range on an older report hides only cleared patterns", async () => {
  b12History();
  store.markers.get("old")!.push(banded("uric_acid", 9, "risk", [3, 6]));
  store.markers.get("new")!.push(banded("uric_acid", 5, "optimal", [3, 6]));
  const older = store.reports[0]!;
  older.verdict = "Markers that we could not check: 1. We could not check 1 page.";
  const { patterns } = await body();
  expect(patterns).toContainEqual(expect.objectContaining({ key: "gout_risk", change: "cleared" }));
  expect(patterns).toContainEqual(
    expect.objectContaining({ key: "b12_deficiency", change: "worsening" }),
  );

  older.verdict = "We could not check every value on this report.";
  expect(await body()).toMatchObject({ latestUnchecked: true, uncheckedCause: "value", patterns });

  older.verdict =
    "Markers that we could not check: 1. Lab ranges that we could not read: 1. We could not check 1 page.";
  expect(await body()).toMatchObject({ latestUnchecked: true, uncheckedCause: "both" });
  expect((await body()).patterns).toEqual(patterns.filter(({ change }) => change !== "cleared"));
});

test("an unreadable lab range keeps an improving pattern without claiming improvement", async () => {
  b12History();
  store.markers.get("old")![0]!.value = 25;
  const before = (await body()).patterns.find(({ key }) => key === "b12_deficiency");
  expect(before?.change).toBe("improving");

  store.reports[0]!.verdict = "Lab ranges that we could not read: 1.";
  const after = (await body()).patterns.find(({ key }) => key === "b12_deficiency");
  expect(after).toEqual({ ...before, change: null });
});

test("Accept-Language hi gives the suggestions and the pattern text in Hindi", async () => {
  b12History();
  const { suggestions, patterns } = await body("hi");
  const devanagari = /\p{Script=Devanagari}/u;
  expect(suggestions.every(({ title, disclaimer }) => devanagari.test(title + disclaimer))).toBe(
    true,
  );
  const b12 = patterns.find(({ key }) => key === "b12_deficiency");
  expect(b12?.name).toMatch(devanagari);
  expect(b12?.description).toMatch(devanagari);
});

test("the dashboard read never calls Claude", async () => {
  b12History();
  claude.create.mockClear();
  expect((await dashboard()).status).toBe(200);
  expect(claude.create).not.toHaveBeenCalled();
});

test("another user's profile answers 404", async () => {
  b12History();
  const res = await dashboard("mallory");
  expect(res.status).toBe(404);
  expect(JSON.stringify(await res.json())).not.toContain("b12_deficiency");
});

test("a missing profile id answers 400", async () => {
  expect((await app.request("/dashboard")).status).toBe(400);
});

test("the family lists each profile with its latest done report and its markers at risk", async () => {
  const self = { profileId: "p-self", name: "Arjun", relation: "self" as const };
  const parent = { profileId: "p-parent", name: "Meena", relation: "parent" as const };
  const child = { profileId: "p-child", name: "Kabir", relation: "child" as const };
  const report = (id: string, date: string, uploadedAt: string, score: number) => ({
    reportId: id,
    date,
    uploadedAt: new Date(uploadedAt),
    score,
    tier: "silver",
  });
  store.family.push(
    { ...self, ...report("self-old", "2026-03-12", "2026-03-14T10:00:00Z", 70) },
    { ...self, ...report("self-new", "2026-09-01", "2026-09-02T10:00:00Z", 74) },
    { ...parent, reportId: null, date: null, uploadedAt: null, score: null, tier: null },
    { ...child, ...report("child-old", "2025-02-10", "2025-02-11T10:00:00Z", 81) },
  );
  store.markers.set("self-old", [marker("ldl", 30, "risk")]);
  store.markers.set("self-new", [
    marker("hba1c", 40, "risk"),
    marker("tsh", 21, "risk"),
    marker("ldl", 22, "watch"),
  ]);
  store.markers.set("child-old", [marker("glucose", 15, "optimal")]);

  const res = await client.dashboard.family.$get();
  expect(res.status).toBe(200);
  expect(await res.json()).toEqual([
    {
      id: "p-self",
      name: "Arjun",
      relation: "self",
      typicalGapDays: null,
      latest: { id: "self-new", date: "2026-09-01", score: 74, tier: "silver", riskCount: 2 },
    },
    { id: "p-parent", name: "Meena", relation: "parent", typicalGapDays: null, latest: null },
    {
      id: "p-child",
      name: "Kabir",
      relation: "child",
      typicalGapDays: null,
      latest: { id: "child-old", date: "2025-02-10", score: 81, tier: "silver", riskCount: 0 },
    },
  ]);
});

test("two done reports from the same date pick the one uploaded last", async () => {
  const self = { profileId: "p-self", name: "Arjun", relation: "self" as const, tier: "gold" };
  store.family.push(
    {
      ...self,
      reportId: "late",
      date: "2026-09-01",
      uploadedAt: new Date("2026-09-03"),
      score: 72,
    },
    {
      ...self,
      reportId: "early",
      date: "2026-09-01",
      uploadedAt: new Date("2026-09-02"),
      score: 70,
    },
  );
  const [row] = await (await client.dashboard.family.$get()).json();
  expect(row?.latest?.id).toBe("late");
});

test("a profile with weekly reports has a typical gap of 7 days", async () => {
  const self = { profileId: "p-self", name: "Arjun", relation: "self" as const, tier: "gold" };
  const dates = [
    "2026-08-04",
    "2026-09-01",
    "2026-09-08",
    "2026-09-15",
    "2026-09-22",
    "2026-09-29",
  ];
  store.family.push(
    ...dates.map((date, i) => ({
      ...self,
      reportId: `r${i}`,
      date,
      uploadedAt: new Date(date),
      score: 70,
    })),
  );
  const [row] = await (await client.dashboard.family.$get()).json();
  expect(row?.typicalGapDays).toBe(7);
});

test("a profile with yearly reports has a typical gap of about a year", async () => {
  const self = { profileId: "p-self", name: "Arjun", relation: "self" as const, tier: "gold" };
  const dates = ["2024-02-10", "2025-02-08", "2026-02-14"];
  store.family.push(
    ...dates.map((date, i) => ({
      ...self,
      reportId: `r${i}`,
      date,
      uploadedAt: new Date(date),
      score: 70,
    })),
  );
  const [row] = await (await client.dashboard.family.$get()).json();
  expect(row?.typicalGapDays).toBe(371);
});

test("the dashboard translates stored failures only for Hindi reads", async () => {
  const error = "This file is already in your reports.";
  store.reports.push({ ...done("failed", "2026-01-01", 0), status: "failed", error });
  expect((await body("hi")).recent[0]?.error).toBe("यह फ़ाइल पहले से आपकी रिपोर्ट में है।");
  expect((await body()).recent[0]?.error).toBe(error);
});

test("Home requires a new upload for a page limit failure", async () => {
  const error = "This report has more than 100 pages. Upload 100 pages or fewer.";
  store.reports.push({ ...done("failed", "2026-01-01", 0), status: "failed", error });
  expect((await body("hi")).recent[0]).toMatchObject({ canRetry: false });
  expect((await body()).recent[0]).toMatchObject({ canRetry: false });
});

test("repeat sugar risk ranks above watch and keeps only worsening changes", async () => {
  const latest = {
    ...done("latest", "2026-02-01", 80),
    patterns: [{ key: "prediabetes", severity: "risk" }],
  };
  store.reports.push(done("prior", "2026-01-01", 80), latest);
  const a1c = (value: number) => ({
    ...marker("hba1c", value, "watch"),
    unit: "%",
    calibratedLow: 4,
    calibratedHigh: 5.6,
  });
  store.markers.set("latest", [a1c(6), marker("homa_ir", 21, "watch")]);
  for (const [value, change] of [
    [6.3, null],
    [5.8, "worsening"],
  ] as const) {
    store.markers.set("prior", [a1c(value)]);
    expect((await body()).patterns).toMatchObject([
      { key: "prediabetes", severity: "risk", change },
      { key: "insulin_resistance", severity: "watch" },
    ]);
  }
});

test("the dashboard uses the matching report's repeat risk for blood sugar", async () => {
  const report = {
    ...done("sugar", "2026-01-01", 80),
    patterns: [
      {
        key: "prediabetes",
        severity: "watch",
        askDoctor: ["A blood sugar value is at risk status. What should I do about this result?"],
      },
    ],
  };
  store.reports.push(report);
  store.markers.set(report.id, [
    { ...marker("hba1c", 6, "watch"), unit: "%", calibratedLow: 4, calibratedHigh: 5.6 },
  ]);
  const risk = expect.objectContaining({
    key: "prediabetes",
    name: "Blood sugar",
    severity: "risk",
  });
  expect((await body()).patterns).toContainEqual(risk);
  report.patterns[0]!.askDoctor = [];
  const repeat = {
    kind: "risk",
    title: "HbA1c 7 % has risk status",
    citedKeys: ["hba1c"],
    citedStudyIds: [],
  };
  findings.set(report.id, [repeat]);
  expect((await body()).patterns).toContainEqual(risk);
});

test.each([false, true])(
  "Home qualifies HbA1c next steps when readings disagree %s",
  async (conflict) => {
    const latest = glucoseOnly("latest", "2026-06-11");
    const alternate = glucoseOnly("alternate", latest.date);
    const watch = { ...banded("hba1c", 6.1, "watch", [4, 5.6]), unit: "%" };
    store.reports.push(latest, alternate);
    store.markers.set(latest.id, [watch]);
    if (conflict) store.markers.set(alternate.id, [{ ...watch, value: 5.2, status: "optimal" }]);

    const { patterns, suggestions } = await body();
    const pattern = patterns.find(({ key }) => key === "prediabetes");
    const habit = suggestions.find(({ kind }) => kind === "habit");
    const retest = suggestions.find(({ kind }) => kind === "retest");
    for (const row of [pattern, habit, retest]) {
      expect(row).toBeDefined();
      if (conflict) expect(row).toHaveProperty("disputed", true);
      else expect(row).not.toHaveProperty("disputed");
    }
  },
);

const ecgVisit = "2026-01-10";
const ecgPerformed = "2026-01-11";

function ecgHistory(studyId: string, value: number, performedAt: string | null, unit = "bpm") {
  return {
    ...marker("heart_rate", value, value >= 150 ? "risk" : "optimal"),
    studyId,
    performedAt,
    unit,
  };
}

test.each([
  ["the same performed day", ecgPerformed, ecgPerformed, "bpm", true],
  ["the report day", ecgVisit, ecgVisit, "bpm", true],
  ["missing performed dates", null, null, "bpm", true],
  ["different performed days", ecgPerformed, "2026-01-12", "bpm", false],
  ["incompatible units", ecgPerformed, ecgPerformed, "ms", false],
] as const)(
  "Home handles study-only ECG readings with %s",
  async (_, firstDay, secondDay, unit, disputed) => {
    store.reports.push(done("earlier", "2026-01-02", 80), done("ecg", ecgVisit, 80));
    store.historyRows.set("earlier", [ecgHistory("early", 150, null)]);
    store.historyRows.set("ecg", [
      ecgHistory("normal", 72, firstDay),
      ecgHistory("risk", 150, secondDay, unit),
    ]);

    const warning = { markerKey: "heart_rate", name: "Heart rate on the ECG", date: ecgVisit };
    expect((await body()).conflicts).toEqual(
      disputed ? { markers: [warning], clearedPatterns: [] } : undefined,
    );
  },
);

test("Home keeps the report-day warning with two performed-day disagreements and a newer clean study", async () => {
  store.reports.push(done("ecg", ecgVisit, 80), done("newer", "2026-01-20", 80));
  store.historyRows.set("ecg", [
    ecgHistory("report-normal", 65, ecgVisit),
    ecgHistory("report-risk", 155, ecgVisit),
    ecgHistory("first-normal", 72, ecgPerformed),
    ecgHistory("first-risk", 150, ecgPerformed),
    ecgHistory("second-normal", 76, "2026-01-12"),
    ecgHistory("second-risk", 160, "2026-01-12"),
  ]);
  const markers = [{ markerKey: "heart_rate", name: "Heart rate on the ECG", date: ecgVisit }];
  expect((await body()).conflicts).toEqual({ markers, clearedPatterns: [] });

  store.historyRows.set("newer", [ecgHistory("clean", 72, "2026-01-21")]);
  expect((await body()).conflicts).toEqual({ markers, clearedPatterns: [] });
});

test("Home leaves an older performed-day disagreement out after a newer clean ECG", async () => {
  store.reports.push(done("ecg", ecgVisit, 80), done("newer", "2026-01-20", 80));
  store.historyRows.set("ecg", [
    ecgHistory("normal", 72, ecgPerformed),
    ecgHistory("risk", 150, ecgPerformed),
  ]);
  store.historyRows.set("newer", [ecgHistory("clean", 72, "2026-01-21")]);
  expect((await body()).conflicts).toBeUndefined();
});

test("Home leaves studies from different reports out of the same performed-day group", async () => {
  store.reports.push(done("first", ecgVisit, 80), done("second", ecgVisit, 80));
  store.historyRows.set("first", [ecgHistory("normal", 72, ecgPerformed)]);
  store.historyRows.set("second", [ecgHistory("risk", 150, ecgPerformed)]);
  expect((await body()).conflicts).toBeUndefined();
});

test("an active thyroid pattern qualifies a disputed optimal reading", async () => {
  const latest = glucoseOnly("latest", "2026-06-11");
  const alternate = glucoseOnly("alternate", latest.date);
  const freeT4 = { ...banded("free_t4", 1.2, "optimal", [0.9, 1.7]), unit: "ng/dL" };
  const tsh = { ...banded("tsh", 6, "watch", [0.45, 4.12]), unit: "µIU/mL" };
  store.reports.push(latest, alternate);
  store.markers.set(latest.id, [freeT4, tsh]);
  store.markers.set(alternate.id, [{ ...freeT4, value: 0.8, status: "watch" }]);

  const { patterns } = await body();
  expect(patterns.find(({ key }) => key === "subclinical_hypothyroidism")).toMatchObject({
    disputed: true,
    matched: expect.arrayContaining([
      expect.objectContaining({ markerKey: "free_t4", value: 1.2, reportId: latest.id }),
    ]),
  });
});

test("a stable prediabetes pattern qualifies a retained disputed reading", async () => {
  const latest = glucoseOnly("latest", "2026-01-02");
  const earlier = glucoseOnly("earlier", "2026-01-01");
  const alternate = glucoseOnly("alternate", earlier.date);
  const glucose = { ...banded("glucose_fasting", 99.4, "watch", [70, 99]), unit: "mg/dL" };
  store.reports.push(latest, earlier, alternate);
  store.markers.set(latest.id, [{ ...glucose, value: 99, status: "optimal" }]);
  store.markers.set(earlier.id, [glucose]);
  store.markers.set(alternate.id, [{ ...glucose, value: 90, status: "optimal" }]);

  const { patterns, conflicts } = await body();
  expect(patterns.find(({ key }) => key === "prediabetes")).toMatchObject({
    change: "stable",
    disputed: true,
    matched: [{ markerKey: "glucose_fasting", value: 99.4, reportId: earlier.id }],
  });
  expect(conflicts).toBeUndefined();
});

test("a disputed potassium reading keeps the urgent suggestion's rank and text", async () => {
  const latest = glucoseOnly("latest", "2026-06-11");
  const alternate = glucoseOnly("alternate", latest.date);
  const risk = { ...banded("potassium", 6.8, "risk", [3.5, 5.1]), unit: "mmol/L" };
  store.reports.push(latest, alternate);
  store.markers.set(latest.id, [risk]);
  const before = (await body()).suggestions.find(({ kind }) => kind === "doctor_now");
  expect(before).toBeDefined();
  expect(before).not.toHaveProperty("disputed");

  store.markers.set(alternate.id, [{ ...risk, value: 4.2, status: "optimal" }]);
  expect((await body()).suggestions.find(({ kind }) => kind === "doctor_now")).toEqual({
    ...before,
    disputed: true,
  });
});

test("a previous day's HbA1c conflict leaves newer rows undisputed", async () => {
  const latest = glucoseOnly("latest", "2026-06-11");
  const earlier = glucoseOnly("earlier", "2026-06-10");
  const alternate = glucoseOnly("alternate", earlier.date);
  const watch = { ...banded("hba1c", 6.1, "watch", [4, 5.6]), unit: "%" };
  store.reports.push(latest, earlier, alternate);
  store.markers.set(latest.id, [{ ...watch, value: 6.2 }]);
  store.markers.set(earlier.id, [watch]);
  store.markers.set(alternate.id, [{ ...watch, value: 5.2, status: "optimal" }]);

  const { patterns, suggestions, conflicts } = await body();
  expect(conflicts?.markers).toMatchObject([{ markerKey: "hba1c", date: earlier.date }]);
  expect(patterns).toContainEqual(expect.objectContaining({ key: "prediabetes" }));
  expect(suggestions).toContainEqual(expect.objectContaining({ kind: "retest" }));
  for (const row of [...patterns, ...suggestions]) expect(row).not.toHaveProperty("disputed");
});

test("a conflict on the second marker's own date qualifies a grouped suggestion", async () => {
  const latest = glucoseOnly("latest", "2026-06-12");
  const earlier = glucoseOnly("earlier", "2026-06-11");
  const alternate = glucoseOnly("alternate", earlier.date);
  const sugar = { ...banded("hba1c", 7.1, "risk", [null, 5.6]), unit: "%" };
  store.reports.push(latest, earlier, alternate);
  const potassium = { ...banded("potassium", 5.8, "risk", [3.5, 5.1]), unit: "mmol/L" };
  store.markers.set(latest.id, [potassium]);
  store.markers.set(earlier.id, [sugar]);
  store.markers.set(alternate.id, [{ ...sugar, value: 5.2, status: "optimal" }]);

  const { suggestions, conflicts } = await body();
  expect(conflicts?.markers).toMatchObject([{ markerKey: "hba1c", date: earlier.date }]);
  expect(suggestions.find(({ kind }) => kind === "doctor_soon")).toMatchObject({
    date: latest.date,
    markerKeys: ["potassium", "hba1c"],
    disputed: true,
  });
});

test("a conflict on another scale leaves selected HbA1c rows undisputed", async () => {
  const latest = glucoseOnly("latest", "2026-06-11");
  const alternate = glucoseOnly("alternate", latest.date);
  store.reports.push(latest, alternate);
  store.markers.set(latest.id, [{ ...banded("hba1c", 6.1, "watch", [4, 5.6]), unit: "%" }]);
  store.markers.set(alternate.id, [
    { ...banded("hba1c", 33, "optimal", [20, 38]), unit: "mmol/mol" },
    { ...banded("hba1c", 48, "risk", [20, 38]), unit: "mmol/mol" },
  ]);

  const { attention, suggestions, patterns, conflicts } = await body();
  expect(attention).toMatchObject([{ markerKey: "hba1c", value: 6.1, unit: "%" }]);
  expect(conflicts).toBeUndefined();
  expect(patterns).toContainEqual(expect.objectContaining({ key: "prediabetes" }));
  expect(suggestions).toContainEqual(expect.objectContaining({ kind: "retest" }));
  for (const row of [...patterns, ...suggestions]) expect(row).not.toHaveProperty("disputed");
});

test.each([
  ["glucose_fasting", "mg/dL", 70, 99, 90, 105, "prediabetes"],
  ["tsh", "µIU/mL", 0.45, 4.12, 3, 6, "subclinical_hypothyroidism"],
])(
  "Home qualifies a disputed %s clearance",
  async (key, unit, low, high, normal, flagged, pattern) => {
    const date = "2026-06-11";
    const past = glucoseOnly("past", "2026-06-10");
    const latest = glucoseOnly("latest", date);
    const alternate = glucoseOnly("alternate", date);
    const optimal = { ...banded(key, normal, "optimal", [low, high]), unit };
    const watch = { ...optimal, value: flagged, status: "watch" as const };
    store.reports.push(latest, alternate, past);
    const freeT4 = { ...banded("free_t4", 1.2, "optimal", [0.9, 1.7]), unit: "ng/dL" };
    store.markers.set(past.id, key === "tsh" ? [watch, freeT4] : [watch]);
    store.markers.set(latest.id, [optimal]);
    const parent = await body();
    expect(parent.patterns).toContainEqual(
      expect.objectContaining({ key: pattern, change: "cleared" }),
    );
    store.markers.set(alternate.id, [watch]);

    const { conflicts, ...legacy } = await body();
    expect(legacy).toEqual(parent);
    expect(conflicts?.markers).toMatchObject([{ markerKey: key, date }]);
    expect(conflicts?.clearedPatterns).toEqual([pattern]);
  },
);

test.each([
  ["HDL without triglycerides", false, false, []],
  ["HDL with triglycerides", true, false, ["insulin_resistance"]],
  ["HOMA-IR", false, true, ["insulin_resistance"]],
])(
  "Home checks clearance evidence for disputed %s",
  async (_, hasTriglycerides, homaConflict, patterns) => {
    const date = "2026-06-11";
    const past = glucoseOnly("past", "2026-06-10");
    const latest = glucoseOnly("latest", date);
    const alternate = glucoseOnly("alternate", date);
    const homa = { ...banded("homa_ir", 2.5, "watch", [null, 2]), unit: "index" };
    const hdl = { ...banded("hdl_cholesterol", 65, "optimal", [40, null]), unit: "mg/dL" };
    const triglycerides = {
      ...banded("triglycerides", 130, "optimal", [null, 150]),
      unit: "mg/dL",
    };
    store.reports.push(latest, alternate, past);
    store.markers.set(past.id, [homa]);
    store.markers.set(latest.id, [
      { ...homa, value: 1.5, status: "optimal" },
      hdl,
      ...(hasTriglycerides ? [triglycerides] : []),
    ]);
    const disputed = homaConflict ? homa : { ...hdl, value: 35, status: "risk" as const };
    store.markers.set(alternate.id, [disputed]);

    const result = await body();
    expect(result.patterns).toContainEqual(
      expect.objectContaining({ key: "insulin_resistance", change: "cleared" }),
    );
    expect(result.conflicts?.clearedPatterns).toEqual(patterns);
  },
);

test.each(["en", "hi"])(
  "a disputed B12 supplement keeps the original suggestion in %s",
  async (locale) => {
    const latest = done("latest", "2026-06-11", 70);
    const alternative = done("alternative", latest.date, 85);
    const earlier = done("earlier", "2026-06-10", 75);
    const b12 = { ...banded("vitamin_b12", 260, "watch", [300, null]), unit: "pg/mL" };
    store.reports.push(latest, alternative, earlier);
    store.markers.set(latest.id, [b12]);
    store.markers.set(earlier.id, [{ ...b12, value: 280 }]);
    const parent = await body(locale);

    store.markers.set(alternative.id, [{ ...b12, value: 350, status: "optimal" }]);
    const { conflicts, ...legacy } = await body(locale);
    expect(legacy).toEqual({
      ...parent,
      suggestions: parent.suggestions.map((suggestion) => ({ ...suggestion, disputed: true })),
    });
    expect(legacy.attention).toMatchObject([{ markerKey: "vitamin_b12", direction: "worsening" }]);
    expect(legacy.suggestions).toContainEqual(
      expect.objectContaining({ kind: "supplement_ask", disputed: true }),
    );
    expect(conflicts?.markers).toMatchObject([{ markerKey: "vitamin_b12", date: latest.date }]);
  },
);

test("a disputed HDL without triglycerides on the earlier day leaves clearance undisputed", async () => {
  const earlier = glucoseOnly("earlier", "2026-06-10");
  const alternate = glucoseOnly("alternate", earlier.date);
  const latest = glucoseOnly("latest", "2026-06-11");
  const homa = { ...banded("homa_ir", 2.5, "watch", [null, 2]), unit: "index" };
  const hdl = { ...banded("hdl_cholesterol", 65, "optimal", [40, null]), unit: "mg/dL" };
  const triglycerides = { ...banded("triglycerides", 130, "optimal", [null, 150]), unit: "mg/dL" };
  store.reports.push(latest, earlier, alternate);
  store.markers.set(alternate.id, [{ ...hdl, value: 35, status: "risk" }]);
  store.markers.set(earlier.id, [hdl, homa]);
  store.markers.set(latest.id, [{ ...homa, value: 1.5, status: "optimal" }, hdl, triglycerides]);

  const { patterns, conflicts } = await body();
  expect(patterns).toContainEqual(
    expect.objectContaining({ key: "insulin_resistance", change: "cleared" }),
  );
  expect(conflicts?.clearedPatterns ?? []).toEqual([]);
});

test("Home shows a held count's earlier risk and the conflict on that risk's date", async () => {
  const key = "neutrophils_abs";
  const risk = glucoseOnly("risk", "2026-06-10");
  const alternate = glucoseOnly("alternate", risk.date);
  const normal = glucoseOnly("normal", "2026-06-11");
  const held = glucoseOnly("held", "2026-06-12");
  const optimal = { ...banded(key, 4, "optimal", [2, 7]), unit: "10^3/µL" };
  store.reports.push(held, normal, risk, alternate);
  store.markers.set(alternate.id, [optimal]);
  store.markers.set(risk.id, [{ ...optimal, value: 0.6, status: "risk" }]);
  store.markers.set(normal.id, [optimal]);
  store.historyRows.set(held.id, [
    {
      ...optimal,
      value: 4000,
      unit: "/cu.mm",
      status: null,
      calibratedLow: null,
      calibratedHigh: null,
    },
  ]);

  const { attention, conflicts } = await body();
  expect(attention).toMatchObject([
    { markerKey: key, value: 0.6, reportId: risk.id, group: "risk" },
  ]);
  expect(conflicts?.markers).toMatchObject([{ markerKey: key, date: risk.date }]);
});

test.each([true, false])(
  "Home uses the first row of an interleaved gap report (gap first: %s)",
  async (gapFirst) => {
    const first = glucoseOnly("first", "2026-06-10");
    const last = glucoseOnly("last", "2026-06-11");
    const gap = glucoseOnly("gap", last.date);
    store.reports.push(last, gap, first);

    const checked = banded("hemoglobin", 8, "risk", [13, 17]);
    const unchecked = { status: null, calibratedLow: null, calibratedHigh: null };
    const firstReport = { reportId: first.id, date: first.date };
    const iron = [
      { ...banded("ferritin", 10, "risk", [30, 150]), unit: "ng/mL" },
      { ...banded("mcv", 70, "watch", [80, 100]), unit: "fL" },
    ];
    const gapReport = { reportId: gap.id, date: gap.date, ...unchecked };
    const lastReport = { reportId: last.id, date: last.date };
    const esr = { ...marker("esr", 20, "watch"), unit: "mm/hr", ...gapReport };
    const hb = { ...checked, value: 14, unit: "gm%", ...gapReport };
    const held = { ...marker("wbc_count", 2, "risk"), ...lastReport, ...unchecked };
    const history = vi
      .spyOn(store.repo, "listMarkerHistory")
      .mockResolvedValueOnce([
        { ...checked, ...firstReport, unit: "gm%" },
        ...iron.map((reading) => ({ ...reading, ...firstReport })),
        ...(gapFirst ? [esr, held, hb] : [held, esr, hb]),
        { ...checked, ...lastReport, value: 12, unit: "g/dL", status: "watch" },
        ...iron.map((reading) => ({ ...reading, ...lastReport })),
      ]);

    const { attention, patterns } = await body().finally(() => history.mockRestore());
    expect(attention).toMatchObject([
      { markerKey: "ferritin", reportId: last.id, direction: "stable" },
      { markerKey: "mcv", reportId: last.id, direction: "stable" },
      { markerKey: "hemoglobin", reportId: last.id, direction: gapFirst ? "stable" : "improving" },
    ]);
    expect(patterns).toContainEqual(
      expect.objectContaining({
        key: "iron_deficiency_anaemia",
        change: gapFirst ? "stable" : "improving",
      }),
    );
  },
);

test("an unreadable lab range hides pattern improvement across an unchecked report", async () => {
  const first = {
    ...glucoseOnly("first", "2026-06-10"),
    verdict: "Lab ranges that we could not read: 1.",
  };
  const gap = glucoseOnly("gap", "2026-06-11");
  const last = glucoseOnly("last", "2026-06-12");
  store.reports.push(last, gap, first);

  const hemoglobin = banded("hemoglobin", 8, "risk", [13, 17]);
  const iron = [
    { ...banded("ferritin", 10, "risk", [30, 150]), unit: "ng/mL" },
    { ...banded("mcv", 70, "watch", [80, 100]), unit: "fL" },
  ];
  store.markers.set(first.id, [{ ...hemoglobin, unit: "gm%" }, ...iron]);
  store.historyRows.set(gap.id, [
    {
      ...hemoglobin,
      value: 14,
      unit: "gm%",
      status: null,
      calibratedLow: null,
      calibratedHigh: null,
    },
  ]);
  store.markers.set(last.id, [
    { ...hemoglobin, value: 12, unit: "g/dL", status: "watch" },
    ...iron,
  ]);

  const { patterns } = await body();
  expect(patterns).toContainEqual(
    expect.objectContaining({ key: "iron_deficiency_anaemia", change: null }),
  );
});

test("a clearance replaced by HbA1c risk leaves no old glucose conflict", async () => {
  const earlier = glucoseOnly("earlier", "2026-06-10");
  const alternate = glucoseOnly("alternate", earlier.date);
  const latest = glucoseOnly("latest", "2026-06-11");
  const glucose = { ...banded("glucose_fasting", 90, "optimal", [70, 99]), unit: "mg/dL" };
  store.reports.push(latest, earlier, alternate);
  store.markers.set(alternate.id, [glucose]);
  store.markers.set(earlier.id, [{ ...glucose, value: 105, status: "watch" }]);
  store.markers.set(latest.id, [glucose]);
  expect((await body()).conflicts?.clearedPatterns).toEqual(["prediabetes"]);

  const hba1c = { ...banded("hba1c", 8, "risk", [null, 5.6]), unit: "%" };
  store.markers.set(latest.id, [glucose, hba1c]);
  const { patterns, conflicts } = await body();
  expect(patterns.find(({ key }) => key === "prediabetes")).toMatchObject({ severity: "risk" });
  expect(conflicts).toBeUndefined();
});
