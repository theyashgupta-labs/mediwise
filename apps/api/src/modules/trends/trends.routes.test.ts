import { doctorLine, runEngine } from "@mediwise/engine";
import { Hono } from "hono";
import { beforeEach, expect, test, vi } from "vitest";
import { handleError } from "../../common/problem.js";
import { denseHistoryReports } from "../../db/dense-history.js";
import type { AuthEnv } from "../../middleware/auth.js";
import { compareRoutes, trendsRoutes } from "./trends.routes.js";

const ids = vi.hoisted(() => ({
  profile: "5f0c6a8e-6c1a-4a39-9c43-2c1f7c3e2a10",
  otherProfile: "6a1d7b9f-7d2b-4b4a-8d54-3d2a8d4f3b21",
  first: "0b4c2a51-1111-4e0f-9a51-6f2b8c1d0e01",
  second: "0b4c2a51-2222-4e0f-9a51-6f2b8c1d0e02",
  third: "0b4c2a51-3333-4e0f-9a51-6f2b8c1d0e03",
  stranger: "0b4c2a51-4444-4e0f-9a51-6f2b8c1d0e04",
}));

const store = vi.hoisted(() => {
  type Report = {
    id: string;
    profileId: string;
    collectedAt: string;
    createdAt?: Date;
    labName?: string | null;
    verdict?: string;
    episodeName?: string | null;
    fileName?: string | null;
  };
  type Row = {
    reportId: string;
    markerKey: string | null;
    value: number | null;
    valueText?: string | null;
    unit: string | null;
    status: "optimal" | "watch" | "risk" | "unknown" | null;
    labRangeLow?: number | null;
    labRangeHigh?: number | null;
    calibratedLow?: number | null;
    calibratedHigh?: number | null;
    labName?: string | null;
    source?: "study" | "lab";
    performedAt?: string | null;
    printedRange?: string | null;
  };
  const reports: Report[] = [];
  const rows: Row[] = [];
  const links: { earlierReportId: string; laterReportId: string }[] = [];
  const header = (report: Report) => ({
    labName: "Lab",
    episodeName: null,
    fileName: `${report.id}.pdf`,
    ...report,
    createdAt: report.createdAt ?? new Date(`${report.collectedAt}T00:00:00Z`),
    score: 70,
    tier: "gold" as const,
  });
  const done = (owner: string, profileId: string) =>
    owner === "alice"
      ? reports
          .filter((report) => report.profileId === profileId)
          .sort(
            (a, b) =>
              a.collectedAt.localeCompare(b.collectedAt) ||
              header(a).createdAt.getTime() - header(b).createdAt.getTime(),
          )
      : [];
  return {
    reports,
    rows,
    links,
    profilesRepo: {
      findProfileById: async (owner: string, id: string) =>
        owner === "alice" && (id === ids.profile || id === ids.otherProfile)
          ? { id, isSelf: id === ids.profile }
          : undefined,
    },
    repo: {
      listDoneReports: async (owner: string, profileId: string) =>
        done(owner, profileId).map(header),
      listMarkerRows: async (owner: string, profileId: string, markerKey?: string) => {
        const inProfile = new Set(done(owner, profileId).map((report) => report.id));
        return rows
          .filter((row) => inProfile.has(row.reportId))
          .filter((row) => (markerKey ? row.markerKey === markerKey : row.markerKey !== null))
          .map((row) => ({
            valueText: null,
            labRangeLow: null,
            labRangeHigh: null,
            calibratedLow: null,
            calibratedHigh: null,
            labName: header(reports.find((report) => report.id === row.reportId)!).labName,
            ...row,
          }));
      },
      findReportProfileId: async (owner: string, id: string) =>
        owner === "alice" ? reports.find((report) => report.id === id)?.profileId : undefined,
    },
    dashboardRepo: {
      listMarkerHistory: async (owner: string, profileId: string) =>
        done(owner, profileId).flatMap((report) =>
          rows
            .filter((row) => row.reportId === report.id && row.markerKey && row.value !== null)
            .map((row) => ({
              valueText: null,
              calibratedLow: null,
              calibratedHigh: null,
              ...row,
              markerKey: row.markerKey!,
              date: report.collectedAt,
            })),
        ),
    },
  };
});

vi.mock("./trends.repo.js", () => store.repo);
vi.mock("../links/links.repo.js", () => ({
  listProfileLinks: async () => store.links,
  listLinks: async () => [],
  listReportsAfter: async () => [],
  listVisitDates: async () => [],
}));
vi.mock("../profiles/profiles.repo.js", () => store.profilesRepo);
vi.mock("../dashboard/dashboard.repo.js", () => store.dashboardRepo);

const app = new Hono<AuthEnv>()
  .use(async (c, next) => {
    c.set("userId", c.req.header("x-user") ?? "alice");
    await next();
  })
  .route("/trends", trendsRoutes)
  .route("/compare", compareRoutes);
app.onError(handleError);

const json = async (path: string, user = "alice", locale = "en") => {
  const res = await app.request(path, { headers: { "x-user": user, "accept-language": locale } });
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
};

beforeEach(() => {
  store.reports.splice(0, store.reports.length);
  store.rows.splice(0, store.rows.length);
  store.links.length = 0;
  store.reports.push(
    { id: ids.first, profileId: ids.profile, collectedAt: "2025-01-10" },
    { id: ids.second, profileId: ids.profile, collectedAt: "2025-07-10" },
    { id: ids.stranger, profileId: ids.otherProfile, collectedAt: "2025-08-01" },
  );
  store.rows.push(
    {
      reportId: ids.first,
      markerKey: "ldl_cholesterol",
      value: 160,
      unit: "mg/dL",
      status: "risk",
    },
    {
      reportId: ids.second,
      markerKey: "ldl_cholesterol",
      value: 120,
      unit: "mg/dL",
      status: "watch",
    },
    {
      reportId: ids.first,
      markerKey: "hdl_cholesterol",
      value: 50,
      unit: "mg/dL",
      status: "optimal",
    },
    {
      reportId: ids.second,
      markerKey: "hdl_cholesterol",
      value: 38,
      unit: "mg/dL",
      status: "watch",
    },
    { reportId: ids.first, markerKey: "sodium", value: 140, unit: "mmol/L", status: "optimal" },
    { reportId: ids.second, markerKey: "sodium", value: 140, unit: "mmol/L", status: "optimal" },
    { reportId: ids.first, markerKey: "hba1c", value: 5.4, unit: "%", status: "optimal" },
    { reportId: ids.second, markerKey: "ferritin", value: 80, unit: "ng/mL", status: "optimal" },
    { reportId: ids.second, markerKey: null, value: 3, unit: null, status: null },
  );
});

test("trends list every marker measured twice, with the change and a direction from the catalog", async () => {
  const { status, body } = await json(`/trends?profileId=${ids.profile}`);
  expect(status).toBe(200);
  expect(body.reportCount).toBe(2);
  const markers = body.markers as unknown as {
    markerKey: string;
    change: unknown;
    direction: string;
    latestStatus: string;
    points: unknown[];
  }[];
  expect(markers.map((marker) => marker.markerKey)).toEqual([
    "ldl_cholesterol",
    "hdl_cholesterol",
    "sodium",
  ]);
  const [ldl, hdl, sodium] = markers;
  expect(ldl).toMatchObject({
    change: { absolute: -40, percent: -25 },
    direction: "improving",
    latestStatus: "watch",
  });
  expect(hdl).toMatchObject({ change: { absolute: -12, percent: -24 }, direction: "worsening" });
  expect(sodium).toMatchObject({ change: { absolute: 0, percent: 0 }, direction: "stable" });
  expect(ldl?.points).toHaveLength(2);
});

test("trends list the markers to keep an eye on, worsening before watch, and a suggestion with the doctor line on each row", async () => {
  const { body } = await json(`/trends?profileId=${ids.profile}`);
  const attention = body.attention as { markerKey: string; group: string; previous: unknown }[];
  expect(attention.map(({ markerKey, group }) => [markerKey, group])).toEqual([
    ["hdl_cholesterol", "worsening"],
    ["ldl_cholesterol", "watch"],
  ]);
  expect(attention[0]).toMatchObject({ value: 38, previous: { value: 50, date: "2025-01-10" } });
  const markers = body.markers as unknown as { markerKey: string; suggestion: string }[];
  expect(markers[0]?.suggestion).toBe(
    "LDL cholesterol moves toward your optimal range. Retest it in 8 to 12 weeks. Ask your doctor before you act on this.",
  );
  for (const { suggestion } of markers) {
    expect(suggestion).toMatch(/Ask your doctor before you act on this\.$/);
  }
});

test("a stored reversed range is absent from the trend and its latest point", async () => {
  store.rows.push({
    reportId: ids.first,
    markerKey: "ferritin",
    value: 70,
    unit: "ng/mL",
    status: "optimal",
  });
  const latest = store.rows.find(
    (row) => row.markerKey === "ferritin" && row.reportId === ids.second,
  )!;
  Object.assign(latest, {
    value: 5,
    status: "risk",
    labRangeLow: 30,
    labRangeHigh: 13,
    calibratedLow: 30,
    calibratedHigh: 13,
  });
  const { body } = await json(`/trends/ferritin?profileId=${ids.profile}`);
  expect(body).toMatchObject({
    latestStatus: "risk",
    calibratedRange: null,
    points: [expect.anything(), { value: 5, labRange: null, calibratedRange: null }],
    suggestion: expect.stringMatching(/^Retest Ferritin /),
  });
});

test("a marker trend in Hindi carries the Hindi suggestion", async () => {
  const res = await app.request(`/trends/hdl_cholesterol?profileId=${ids.profile}`, {
    headers: { "x-user": "alice", "accept-language": "hi" },
  });
  const body = (await res.json()) as { suggestion: string };
  expect(body.suggestion).toMatch(/^8 से 12 हफ़्ते में HDL cholesterol का दोबारा टेस्ट करें/);
  expect(body.suggestion).toMatch(/डॉक्टर से पूछें।$/);
});

test("a large move that stays inside the optimal range is stable and still shows the change", async () => {
  const optimal = (markerKey: string, unit: string, low: number | null, high: number) =>
    [ids.first, ids.second].map((reportId, index) => ({
      reportId,
      markerKey,
      value: { basophils_pct: [0.4, 0], iron: [158.6, 75] }[markerKey]?.[index] ?? null,
      unit,
      status: "optimal" as const,
      calibratedLow: low,
      calibratedHigh: high,
    }));
  store.rows.push(...optimal("basophils_pct", "%", null, 1), ...optimal("iron", "µg/dL", 65, 175));
  const { body } = await json(`/trends?profileId=${ids.profile}`);
  const markers = body.markers as unknown as { markerKey: string }[];
  expect(markers.find(({ markerKey }) => markerKey === "basophils_pct")).toMatchObject({
    change: { absolute: -0.4, percent: -100 },
    direction: "stable",
  });
  expect(markers.find(({ markerKey }) => markerKey === "iron")).toMatchObject({
    change: { absolute: -83.6, percent: -52.7 },
    direction: "stable",
  });
});

test("a point in another unit leaves the series, so values never mix units", async () => {
  store.reports.push({ id: ids.third, profileId: ids.profile, collectedAt: "2026-01-10" });
  store.rows.push({
    reportId: ids.third,
    markerKey: "ldl_cholesterol",
    value: 3.1,
    unit: "mmol/L",
    status: "watch",
  });
  const { body } = await json(`/trends/ldl_cholesterol?profileId=${ids.profile}`);
  expect(body.unit).toBe("mmol/L");
  expect(body.points).toHaveLength(1);
});

test("a marker trend returns every point and the latest calibrated range", async () => {
  store.rows[1] = { ...store.rows[1]!, calibratedLow: null, calibratedHigh: 100 };
  const { status, body } = await json(`/trends/ldl_cholesterol?profileId=${ids.profile}`);
  expect(status).toBe(200);
  expect(body).toMatchObject({
    name: expect.any(String),
    unit: "mg/dL",
    calibratedRange: { low: null, high: 100 },
    points: [
      { reportId: ids.first, value: 160, status: "risk" },
      { reportId: ids.second, value: 120, status: "watch" },
    ],
  });
});

test("a repeat within 30 days and a pair of linked reports mark their points as linked", async () => {
  store.reports.push({ id: ids.third, profileId: ids.profile, collectedAt: "2025-07-25" });
  store.rows.push({
    reportId: ids.third,
    markerKey: "ldl_cholesterol",
    value: 110,
    unit: "mg/dL",
    status: "watch",
  });
  const linked = async () => {
    const { body } = await json(`/trends/ldl_cholesterol?profileId=${ids.profile}`);
    return (body.points as { linked: boolean }[]).map((point) => point.linked);
  };

  expect(await linked()).toEqual([false, true, true]);
  store.links.push({ earlierReportId: ids.first, laterReportId: ids.second });
  expect(await linked()).toEqual([true, true, true]);
});

test("a point of a report inside an episode carries the episode name, the others carry null", async () => {
  store.reports.find((report) => report.id === ids.second)!.episodeName = "Thyroid workup";
  const { body } = await json(`/trends/ldl_cholesterol?profileId=${ids.profile}`);

  expect((body.points as { episode: string | null }[]).map((point) => point.episode)).toEqual([
    null,
    "Thyroid workup",
  ]);
});

test("two reports with one collection date give one point, the newest value, with the other value in sameDay", async () => {
  store.reports.push({
    id: ids.third,
    profileId: ids.profile,
    collectedAt: "2025-07-10",
    labName: "Second lab",
  });
  store.rows.push({
    reportId: ids.third,
    markerKey: "ldl_cholesterol",
    value: 110,
    unit: "mg/dL",
    status: "watch",
  });
  const { body } = await json(`/trends/ldl_cholesterol?profileId=${ids.profile}`);
  expect(body.points).toMatchObject([
    { reportId: ids.first, value: 160, labName: "Lab", sameDay: [] },
    {
      reportId: ids.third,
      value: 110,
      labName: "Second lab",
      sameDay: [
        {
          reportId: ids.second,
          collectedAt: "2025-07-10",
          createdAt: "2025-07-10T00:00:00.000Z",
          value: 120,
          labName: "Lab",
          status: "watch",
        },
      ],
    },
  ]);
  expect(body.change).toEqual({ absolute: -50, percent: -31.3 });
});

test("a point is marked as a lab change only where its lab differs from the last named lab", async () => {
  store.reports.splice(0, 2);
  const labs = ["Lab A", " lab  a ", null, "Lab B", "Lab B"];
  labs.forEach((labName, index) => {
    const id = `0b4c2a51-5555-4e0f-9a51-6f2b8c1d0e1${index}`;
    store.reports.push({
      id,
      profileId: ids.profile,
      collectedAt: `2025-0${index + 1}-10`,
      labName,
    });
    store.rows.push({
      reportId: id,
      markerKey: "ldl_cholesterol",
      value: 100 + index,
      unit: "mg/dL",
      status: "optimal",
    });
  });
  const { body } = await json(`/trends/ldl_cholesterol?profileId=${ids.profile}`);
  const points = body.points as { labChange: boolean }[];
  expect(points.map((point) => point.labChange)).toEqual([false, false, false, true, false]);
  expect(body.labCount).toBe(2);
});

test("each point carries the lab range and the optimal range of its own report", async () => {
  store.reports[1] = { ...store.reports[1]!, labName: "Second lab" };
  store.rows[0] = { ...store.rows[0]!, labRangeLow: null, labRangeHigh: 130 };
  store.rows[1] = {
    ...store.rows[1]!,
    labRangeLow: null,
    labRangeHigh: 100,
    calibratedLow: null,
    calibratedHigh: 90,
  };
  const { body } = await json(`/trends/ldl_cholesterol?profileId=${ids.profile}`);
  expect(body.points).toMatchObject([
    { labName: "Lab", labChange: false, labRange: { low: null, high: 130 }, calibratedRange: null },
    {
      labName: "Second lab",
      labChange: true,
      labRange: { low: null, high: 100 },
      calibratedRange: { low: null, high: 90 },
    },
  ]);
  expect(body.labCount).toBe(2);
});

test("a point takes the lab of its marker's file, not the lab of the report", async () => {
  store.rows[1] = { ...store.rows[1]!, labName: "Second file lab" };
  const { body } = await json(`/trends/ldl_cholesterol?profileId=${ids.profile}`);
  const points = body.points as { labName: string | null; labChange: boolean }[];
  expect(points.map((point) => point.labName)).toEqual(["Lab", "Second file lab"]);
  expect(points.map((point) => point.labChange)).toEqual([false, true]);
});

test("a series from one lab has no lab change and a lab count of one", async () => {
  const { body } = await json(`/trends/ldl_cholesterol?profileId=${ids.profile}`);
  const points = body.points as { labChange: boolean }[];
  expect(points.some((point) => point.labChange)).toBe(false);
  expect(body.labCount).toBe(1);
});

test("a marker without results, or not in the catalog, returns 404", async () => {
  expect((await json(`/trends/vitamin_d?profileId=${ids.profile}`)).status).toBe(404);
  expect((await json(`/trends/not_a_marker?profileId=${ids.profile}`)).status).toBe(404);
});

test("another user's profile returns 404 for trends", async () => {
  expect((await json(`/trends?profileId=${ids.profile}`, "bob")).status).toBe(404);
});

test("compare returns both reports for upper-case report ids", async () => {
  const { status, body } = await json(
    `/compare?a=${ids.first.toUpperCase()}&b=${ids.second.toUpperCase()}`,
  );
  expect(status).toBe(200);
  expect(body).toMatchObject({
    a: { id: ids.first },
    b: { id: ids.second },
    summary: { improved: 1, worsened: 1 },
  });
});

test("compare gives a verdict per marker and counts them", async () => {
  const { status, body } = await json(`/compare?a=${ids.first}&b=${ids.second}`);
  expect(status).toBe(200);
  expect(body.a).toMatchObject({ id: ids.first, fileName: `${ids.first}.pdf` });
  expect(body.summary).toEqual({ improved: 1, worsened: 1, same: 1, new: 1, gone: 1 });
  const rows = (body.groups as unknown as { rows: { markerKey: string }[] }[]).flatMap(
    (group) => group.rows,
  );
  expect(rows).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        markerKey: "ldl_cholesterol",
        valueA: 160,
        valueB: 120,
        change: { absolute: -40, percent: -25 },
        verdictChange: "improved",
      }),
      expect.objectContaining({ markerKey: "hdl_cholesterol", verdictChange: "worsened" }),
      expect.objectContaining({ markerKey: "hba1c", valueB: null, verdictChange: "gone" }),
      expect.objectContaining({ markerKey: "ferritin", valueA: null, verdictChange: "new" }),
    ]),
  );
});

test("compare without ids uses the latest two reports, and with b alone the report before b", async () => {
  store.reports.push({ id: ids.third, profileId: ids.profile, collectedAt: "2026-01-10" });
  const latest = await json(`/compare?profileId=${ids.profile}`);
  expect(latest.body).toMatchObject({ a: { id: ids.second }, b: { id: ids.third } });
  const previous = await json(`/compare?b=${ids.second}`);
  expect(previous.body).toMatchObject({ a: { id: ids.first }, b: { id: ids.second } });
  const first = await json(`/compare?b=${ids.first}`);
  expect(first.body).toMatchObject({ a: null, b: { id: ids.first }, groups: [] });
});

test("compare takes any two reports, not only two in a row", async () => {
  store.reports.push({ id: ids.third, profileId: ids.profile, collectedAt: "2026-01-10" });
  store.rows.push({
    reportId: ids.third,
    markerKey: "ldl_cholesterol",
    value: 100,
    unit: "mg/dL",
    status: "optimal",
  });
  const { body } = await json(`/compare?a=${ids.first}&b=${ids.third}`);
  expect(body).toMatchObject({ a: { id: ids.first }, b: { id: ids.third } });
  const rows = (body.groups as unknown as { rows: { markerKey: string }[] }[]).flatMap(
    (group) => group.rows,
  );
  expect(rows).toContainEqual(
    expect.objectContaining({ markerKey: "ldl_cholesterol", valueA: 160, valueB: 100 }),
  );
});

test("compare puts the older report first when the pair comes newest first", async () => {
  const { body } = await json(`/compare?a=${ids.second}&b=${ids.first}`);
  expect(body).toMatchObject({ a: { id: ids.first }, b: { id: ids.second } });
  expect(body.summary).toMatchObject({ improved: 1, worsened: 1 });
});

test("compare with b alone skips a report of the same date as b", async () => {
  store.reports.push({ id: ids.third, profileId: ids.profile, collectedAt: "2025-07-10" });
  const { body } = await json(`/compare?b=${ids.third}`);
  expect(body).toMatchObject({ a: { id: ids.first }, b: { id: ids.third } });
});

test("compare gives a value from another unit only when the engine converts it", async () => {
  store.rows.splice(0, store.rows.length);
  store.rows.push(
    { reportId: ids.first, markerKey: "ldl_cholesterol", value: 4, unit: "mmol/L", status: null },
    { reportId: ids.second, markerKey: "ldl_cholesterol", value: 120, unit: "mg/dL", status: null },
    { reportId: ids.first, markerKey: "hdl_cholesterol", value: 50, unit: "mg%", status: null },
    { reportId: ids.second, markerKey: "hdl_cholesterol", value: 45, unit: "mg/dL", status: null },
  );
  const { body } = await json(`/compare?a=${ids.first}&b=${ids.second}`);
  const rows = (body.groups as unknown as { rows: { markerKey: string }[] }[]).flatMap(
    (group) => group.rows,
  );
  expect(rows).toEqual([
    expect.objectContaining({ markerKey: "ldl_cholesterol", valueA: 155, unit: "mg/dL" }),
    expect.objectContaining({ markerKey: "hdl_cholesterol", valueA: null, change: null }),
  ]);
});

test("compare returns 404 for reports of two profiles or of another owner", async () => {
  expect((await json(`/compare?a=${ids.stranger}&b=${ids.second}`)).status).toBe(404);
  expect((await json(`/compare?a=${ids.first}&b=${ids.second}`, "bob")).status).toBe(404);
});

test("compare without b or a profile returns 400", async () => {
  expect((await json(`/compare?a=${ids.first}`)).status).toBe(400);
});

test("study measurements and vitals trend in their own categories", async () => {
  store.rows.push(
    { reportId: ids.first, markerKey: "qtc_interval", value: 420, unit: "ms", status: "optimal" },
    { reportId: ids.second, markerKey: "qtc_interval", value: 433, unit: "ms", status: "optimal" },
    { reportId: ids.first, markerKey: "bmi", value: 25.1, unit: "kg/m²", status: "watch" },
    { reportId: ids.second, markerKey: "bmi", value: 26.5, unit: "kg/m²", status: "watch" },
  );

  const { body } = await json(`/trends?profileId=${ids.profile}`);

  expect(body.categories).toEqual(
    expect.arrayContaining([
      { key: "vitals", label: "Vitals" },
      { key: "studies", label: "Scans and ECG" },
    ]),
  );
  const markers = body.markers as unknown as { markerKey: string; category: string }[];
  expect(markers.filter((item) => ["vitals", "studies"].includes(item.category))).toEqual([
    expect.objectContaining({ markerKey: "bmi", category: "vitals" }),
    expect.objectContaining({ markerKey: "qtc_interval", category: "studies" }),
  ]);
  const { status } = await json(`/trends/qtc_interval?profileId=${ids.profile}`);
  expect(status).toBe(200);
});

test.each([
  ["stable", "an optimal baseline and an unchecked result", 14, "optimal", 9, null],
  ["stable", "an unchecked baseline and an optimal result", 14, null, 9, "optimal"],
  ["stable", "two unchecked results", 14, null, 9, null],
  ["worsening", "a higher unchecked result", 9, "optimal", 14, null],
  ["improving", "two assessed results moving toward optimal", 18, "risk", 9, "optimal"],
] as const)(
  "a liver length trend reports %s with %s",
  async (direction, _, from, before, to, after) => {
    const marker = { markerKey: "liver_length", unit: "cm", source: "study" as const };
    store.rows.push(
      { ...marker, reportId: ids.first, value: from, status: before },
      { ...marker, reportId: ids.second, value: to, status: after },
    );

    const detail = await json(`/trends/liver_length?profileId=${ids.profile}`);
    expect(detail.status).toBe(200);
    expect(detail.body).toMatchObject({
      direction,
      points: [
        { value: from, status: before ?? "unknown" },
        { value: to, status: after ?? "unknown" },
      ],
    });
    if (after === null) {
      expect(detail.body.suggestion).toBe(
        "Measure Liver length again at your next checkup. " +
          "Ask your doctor before you act on this.",
      );
    }
    const list = await json(`/trends?profileId=${ids.profile}`);
    expect(list.body.markers).toContainEqual(detail.body);
  },
);

test.each([false, true])(
  "study repeats keep the cautious result in reverse order %s",
  async (reverse) => {
    const marker = { markerKey: "liver_length", unit: "cm", source: "study" as const };
    const repeat = { ...marker, reportId: ids.second };
    const outside = { ...repeat, value: 15.5, status: null, printedRange: "less than 15 cm" };
    const unchecked = { ...repeat, value: 13, status: null };
    const optimal = { ...repeat, value: 14, status: "optimal" as const };
    const watch = { ...repeat, value: 17, status: "watch" as const };
    const risk = { ...repeat, value: 18, status: "risk" as const };
    const lowerOutside = { ...outside, value: 13, printedRange: "above 14 cm" };
    const increasingOptimal = { ...optimal, value: 15.5 };
    const alias = { ...outside, unit: "cms", printedRange: "< 15 cm" };
    const millimeters = { ...outside, value: 155, unit: "mm", printedRange: "< 150 mm" };
    const equalOutside = { ...outside, value: 15, printedRange: "< 14 cm" };
    const cases = [
      [[outside, optimal], outside, "worsening", "worsened"],
      [[outside, watch], watch, "worsening", "worsened"],
      [[outside, risk], risk, "worsening", "worsened"],
      reverse
        ? ([[outside, unchecked], unchecked, "stable", "same"] as const)
        : ([[outside, unchecked], outside, "worsening", "worsened"] as const),
      [[unchecked, optimal], optimal, "improving", "same"],
      [[unchecked, increasingOptimal], increasingOptimal, "worsening", "worsened"],
      [[lowerOutside, increasingOptimal], lowerOutside, "worsening", "worsened"],
      [[equalOutside, increasingOptimal], equalOutside, "worsening", "worsened"],
      [[alias, optimal], alias, "worsening", "worsened"],
      [[millimeters, optimal], optimal, "improving", "same"],
      [[lowerOutside, outside, optimal], outside, "worsening", "worsened"],
    ] as const;

    for (const [repeats, selected, direction, verdictChange] of cases) {
      store.rows.splice(
        0,
        store.rows.length,
        { ...marker, reportId: ids.first, value: 15, status: "optimal" },
        ...(reverse ? repeats.toReversed() : repeats),
      );
      const status = selected.status ?? "unknown";
      const detail = await json(`/trends/liver_length?profileId=${ids.profile}`);
      expect(detail.status).toBe(200);
      expect(detail.body).toMatchObject({
        direction,
        unit: marker.unit,
        points: [
          { value: 15, status: "optimal" },
          { value: selected.value, status },
        ],
      });
      const list = await json(`/trends?profileId=${ids.profile}`);
      expect(list.body.markers).toContainEqual(detail.body);

      const compare = await json(`/compare?a=${ids.first}&b=${ids.second}`);
      expect(compare.status).toBe(200);
      expect(compare.body.groups).toMatchObject([
        {
          rows: [
            {
              valueA: 15,
              valueB: selected.value,
              unit: marker.unit,
              statusB: status,
              verdictChange,
            },
          ],
        },
      ]);
    }
  },
);

test("a study row for HDL keeps the optimal readings in either stored order", async () => {
  const marker = { markerKey: "hdl_cholesterol", unit: "mg/dL", source: "study" as const };
  const repeat = { ...marker, reportId: ids.second };
  const optimal = { ...repeat, value: 60, status: "optimal" as const };
  const outside = { ...repeat, value: 65, status: null, printedRange: "> 70 mg/dL" };

  for (const repeats of [
    [optimal, outside],
    [outside, optimal],
  ]) {
    store.rows.splice(
      0,
      store.rows.length,
      { ...marker, reportId: ids.first, value: 65, status: "optimal" },
      ...repeats,
    );

    const detail = await json(`/trends/hdl_cholesterol?profileId=${ids.profile}`);
    expect(detail.status).toBe(200);
    expect(detail.body).toMatchObject({
      direction: "worsening",
      points: [
        { value: 65, status: "optimal" },
        { value: 60, status: "optimal" },
      ],
    });
  }
});

test("an earlier replaced study reading keeps the original worsening warning", async () => {
  const marker = { markerKey: "liver_length", unit: "cm", source: "study" as const };
  store.rows.splice(
    0,
    store.rows.length,
    { ...marker, reportId: ids.first, value: 14, status: "optimal" },
    { ...marker, reportId: ids.first, value: 15.5, status: null, printedRange: "< 15 cm" },
    { ...marker, reportId: ids.second, value: 15, status: "optimal" },
  );

  const detail = await json(`/trends/liver_length?profileId=${ids.profile}`);
  expect(detail.status).toBe(200);
  expect(detail.body).toMatchObject({
    direction: "worsening",
    points: [
      { value: 15.5, status: "unknown" },
      { value: 15, status: "optimal" },
    ],
  });
  const list = await json(`/trends?profileId=${ids.profile}`);
  expect(list.body.markers).toContainEqual(detail.body);

  const compare = await json(`/compare?a=${ids.first}&b=${ids.second}`);
  expect(compare.body.groups).toMatchObject([
    { rows: [{ valueA: 15.5, valueB: 15, statusA: "unknown", verdictChange: "worsened" }] },
  ]);
});

test("a selected study repeat stays separate from an earlier incompatible scale", async () => {
  const marker = { markerKey: "liver_length", source: "study" as const };
  store.rows.splice(
    0,
    store.rows.length,
    { ...marker, reportId: ids.first, value: 15, unit: "cm", status: "optimal" },
    { ...marker, reportId: ids.second, value: 140, unit: "mm", status: "optimal" },
    {
      ...marker,
      reportId: ids.second,
      value: 155,
      unit: "mm",
      status: null,
      printedRange: "< 150 mm",
    },
  );

  const detail = await json(`/trends/liver_length?profileId=${ids.profile}`);
  expect(detail.status).toBe(200);
  expect(detail.body).toMatchObject({
    unit: "mm",
    direction: "stable",
    change: null,
    points: [{ value: 155, status: "unknown" }],
  });
  const compare = await json(`/compare?a=${ids.first}&b=${ids.second}`);
  expect(compare.body.groups).toMatchObject([
    { rows: [{ valueA: null, valueB: 155, unit: "mm", change: null }] },
  ]);
});

test("an unchecked LDL result keeps its improving direction", async () => {
  const latest = store.rows.find(
    ({ markerKey, reportId }) => markerKey === "ldl_cholesterol" && reportId === ids.second,
  )!;
  latest.status = null;

  const { body } = await json(`/trends/ldl_cholesterol?profileId=${ids.profile}`);
  expect(body).toMatchObject({ direction: "improving", latestStatus: "unknown" });
});

test("a watch study result after an unchecked baseline suggests a retest", async () => {
  const marker = { markerKey: "liver_length", unit: "cm", source: "study" as const };
  store.rows.push(
    { ...marker, reportId: ids.first, value: 19, status: null },
    { ...marker, reportId: ids.second, value: 17, status: "watch", calibratedHigh: 16 },
  );

  const { body } = await json(`/trends/liver_length?profileId=${ids.profile}`);
  expect(body.suggestion).toBe(
    "Retest Liver length in 8 to 12 weeks. Ask your doctor before you act on this.",
  );
});

test("the 12-report fixture gives one glucose point per day, with the same-day value kept for the tooltip", async () => {
  store.reports.splice(0, store.reports.length);
  store.rows.splice(0, store.rows.length);
  denseHistoryReports("2026-10-13").forEach((report, index) => {
    const id = `0b4c2a51-6666-4e0f-9a51-6f2b8c1d0e${String(index).padStart(2, "0")}`;
    store.reports.push({
      id,
      profileId: ids.profile,
      collectedAt: report.collectedAt,
      labName: report.labName,
    });
    store.rows.push(...report.markers.map((marker) => ({ ...marker, reportId: id })));
  });
  const { body } = await json(`/trends/glucose_fasting?profileId=${ids.profile}`);
  const points = body.points as { collectedAt: string; value: number; sameDay: unknown[] }[];
  expect(points).toHaveLength(11);
  expect(points.find(({ collectedAt }) => collectedAt === "2026-09-15")).toMatchObject({
    value: 98,
    sameDay: [{ value: 95, labName: "Moon Labs" }],
  });
  expect(body.change).toEqual({ absolute: -3, percent: -3.2 });
});

test("an earlier value is each marker's newest value from an earlier date, even two reports back", async () => {
  store.reports.push({ id: ids.third, profileId: ids.profile, collectedAt: "2025-12-01" });
  store.rows.push(
    { reportId: ids.third, markerKey: "hba1c", value: 5.8, unit: "%", status: "watch" },
    { reportId: ids.third, markerKey: "ldl_cholesterol", value: 110, unit: "mg/dL", status: null },
    { reportId: ids.third, markerKey: "vitamin_d", value: 30, unit: "ng/mL", status: null },
  );
  const { body } = await json(`/compare/earlier?reportId=${ids.third}`);
  expect(body).toEqual([
    expect.objectContaining({ markerKey: "hba1c", value: 5.4, reportId: ids.first }),
    expect.objectContaining({
      markerKey: "ldl_cholesterol",
      value: 120,
      reportId: ids.second,
      collectedAt: "2025-07-10",
      labName: "Lab",
    }),
  ]);
});

test("an earlier value skips a report of the same date, keeps a text result and converts the unit", async () => {
  store.reports.push({ id: ids.third, profileId: ids.profile, collectedAt: "2025-07-10" });
  store.rows.push(
    {
      reportId: ids.first,
      markerKey: "urine_protein",
      value: null,
      valueText: "Negative",
      unit: null,
      status: "optimal",
    },
    {
      reportId: ids.third,
      markerKey: "urine_protein",
      value: null,
      valueText: "Trace",
      unit: null,
      status: "watch",
    },
    { reportId: ids.first, markerKey: "glucose_fasting", value: 5, unit: "mmol/L", status: null },
    { reportId: ids.third, markerKey: "glucose_fasting", value: 95, unit: "mg/dL", status: null },
    { reportId: ids.third, markerKey: "ldl_cholesterol", value: 100, unit: "mg/dL", status: null },
  );
  const { body } = await json(`/compare/earlier?reportId=${ids.third}`);
  const values = Object.fromEntries(
    (body as unknown as { markerKey: string; value: unknown }[]).map((item) => [
      item.markerKey,
      item.value,
    ]),
  );
  expect(values).toEqual({ ldl_cholesterol: 160, urine_protein: "Negative", glucose_fasting: 90 });
});

test("an upper-case report id returns earlier marker values", async () => {
  const { status, body } = await json(`/compare/earlier?reportId=${ids.second.toUpperCase()}`);
  expect(status).toBe(200);
  expect(body).toContainEqual(
    expect.objectContaining({ markerKey: "ldl_cholesterol", value: 160, reportId: ids.first }),
  );
});

test("earlier values return 404 for a report of another owner", async () => {
  expect((await json(`/compare/earlier?reportId=${ids.second}`, "bob")).status).toBe(404);
});

test("the second full panel of the 12-report fixture takes earlier values from the first full panel", async () => {
  store.reports.splice(0, store.reports.length);
  store.rows.splice(0, store.rows.length);
  const id = (index: number) =>
    `0b4c2a51-6666-4e0f-9a51-6f2b8c1d0e${String(index).padStart(2, "0")}`;
  const dense = denseHistoryReports("2026-10-13");
  dense.forEach((report, index) => {
    store.reports.push({
      id: id(index),
      profileId: ids.profile,
      collectedAt: report.collectedAt,
      labName: report.labName,
    });
    store.rows.push(...report.markers.map((marker) => ({ ...marker, reportId: id(index) })));
  });
  const panel = dense.findIndex((report) => report.labName === "Moon Labs");
  const { body } = await json(`/compare/earlier?reportId=${id(panel)}`);
  const earlier = body as unknown as { markerKey: string; collectedAt: string; labName: string }[];
  const between = new Set(
    dense.slice(1, panel).flatMap((report) => report.markers.map((marker) => marker.markerKey)),
  );
  const byKey = new Map(earlier.map((item) => [item.markerKey, item]));
  expect(byKey.get("glucose_fasting")).toMatchObject({ collectedAt: "2026-09-08" });
  expect(byKey.get("hba1c")).toMatchObject({ collectedAt: "2026-09-01" });
  const others = earlier.filter((item) => !between.has(item.markerKey));
  expect(others.length).toBeGreaterThan(40);
  expect(new Set(others.map((item) => `${item.collectedAt} ${item.labName}`))).toEqual(
    new Set(["2026-08-04 Sunrise Diagnostics"]),
  );
});

test("in the weekly 12-report fixture only rechecks of a watch or risk glucose value are linked", async () => {
  store.reports.splice(0, store.reports.length);
  store.rows.splice(0, store.rows.length);
  denseHistoryReports("2026-10-13").forEach((report, index) => {
    const id = `0b4c2a51-6666-4e0f-9a51-6f2b8c1d0e${String(index).padStart(2, "0")}`;
    store.reports.push({ id, profileId: ids.profile, collectedAt: report.collectedAt });
    store.rows.push(...report.markers.map((marker) => ({ ...marker, reportId: id })));
  });
  const linked = async () => {
    const { body } = await json(`/trends/glucose_fasting?profileId=${ids.profile}`);
    return (body.points as { status: string; linked: boolean }[]).map(
      ({ status, linked }) => `${status}:${linked}`,
    );
  };

  expect(await linked()).toEqual([
    "watch:true",
    "watch:true",
    "watch:true",
    "optimal:true",
    ...Array<string>(7).fill("optimal:false"),
  ]);
  const october = store.reports.find(({ collectedAt }) => collectedAt === "2026-10-06")!;
  const row = store.rows.find(
    (item) => item.reportId === october.id && item.markerKey === "glucose_fasting",
  )!;
  row.status = "risk";
  expect((await linked()).slice(-3)).toEqual(["optimal:false", "risk:true", "optimal:true"]);
});

test.each([true, false])("only an older flag affects verdict change (older=%s)", async (older) => {
  const glucose = {
    markerKey: "glucose_fasting",
    unit: "mg/dL",
    calibratedLow: 70,
    calibratedHigh: 99,
  };
  const flagged = { ...glucose, value: 90, status: null };
  const risk = { ...glucose, value: 130, status: "risk" as const };
  store.rows.length = 0;
  store.rows.push(
    { reportId: ids.first, ...(older ? flagged : risk) },
    { reportId: ids.second, ...(older ? risk : flagged) },
  );
  const { body } = await json(`/compare?a=${ids.first}&b=${ids.second}`);
  expect(body.groups).toMatchObject([
    {
      rows: [
        {
          statusA: older ? "unknown" : "risk",
          statusB: older ? "risk" : "unknown",
          verdictChange: older ? "worsened" : "same",
        },
      ],
    },
  ]);
  const trend = await json(`/trends/glucose_fasting?profileId=${ids.profile}`);
  const band = { low: 70, high: 99 };
  expect(trend.body).toMatchObject({
    direction: older ? "worsening" : "stable",
    calibratedRange: older ? band : null,
    points: [{ calibratedRange: older ? null : band }, { calibratedRange: older ? band : null }],
  });
});

test("a withheld white cell count keeps the warning for a rising unbounded trend", async () => {
  const base = { markerKey: "eosinophils_abs", unit: "10^3/µL", calibratedHigh: 0.5 };
  store.rows.length = 0;
  store.rows.push(
    { ...base, reportId: ids.first, value: 0.2, status: "optimal" },
    { ...base, reportId: ids.second, value: 0.3, status: null },
  );
  const trend = await json(`/trends/eosinophils_abs?profileId=${ids.profile}`);
  expect(trend.body).toMatchObject({ direction: "worsening", latestStatus: "unknown" });
  const compared = await json(`/compare?a=${ids.first}&b=${ids.second}`);
  expect(compared.body.summary).toMatchObject({ worsened: 1 });
});

test("Trends and Compare combine page and range warnings across reports", async () => {
  store.reports[0]!.verdict = "Lab ranges that we could not read: 1.";
  const trends = `/trends?profileId=${ids.profile}`;
  const compare = `/compare?a=${ids.first}&b=${ids.second}`;
  for (const path of [trends, compare]) {
    expect((await json(path)).body).toMatchObject({ unchecked: true, uncheckedCause: "range" });
  }
  store.reports[1]!.verdict = "We could not check 1 page.";
  for (const path of [trends, compare]) {
    expect((await json(path)).body).toMatchObject({ unchecked: true, uncheckedCause: "both" });
  }
});

test.each([
  ["Negative", null, "Positive", "risk", "worsened"],
  ["Inconclusive", null, "Positive", "risk", "same"],
  ["Positive", "risk", "Negative", null, "same"],
] as const)(
  "Compare reads %s with status %s followed by %s with status %s as %s",
  async (valueA, statusA, valueB, statusB, verdictChange) => {
    const base = { markerKey: "hbsag", value: null, unit: null };
    store.rows.length = 0;
    store.rows.push(
      { ...base, reportId: ids.first, valueText: valueA, status: statusA },
      { ...base, reportId: ids.second, valueText: valueB, status: statusB },
    );
    const { body } = await json(`/compare?a=${ids.first}&b=${ids.second}`);
    expect(body.groups).toMatchObject([{ rows: [{ valueA, valueB, verdictChange }] }]);
  },
);

test("an old unchecked eosinophil count without bounds cannot report improvement", async () => {
  const base = { markerKey: "eosinophils_abs", unit: "10^3/µL" };
  store.rows.length = 0;
  store.rows.push(
    { ...base, reportId: ids.first, value: 0.4, status: "optimal", calibratedHigh: 0.5 },
    { ...base, reportId: ids.second, value: 0.3, status: null },
  );
  const trend = await json(`/trends/eosinophils_abs?profileId=${ids.profile}`);
  expect(trend.body).toMatchObject({ direction: "stable", latestStatus: "unknown" });
});

test("compare counts a risk to watch swing across the range as worsened", async () => {
  const calcium = {
    markerKey: "calcium",
    unit: "mg/dL",
    calibratedLow: 8.6,
    calibratedHigh: 10.2,
  };
  store.rows.length = 0;
  store.rows.push(
    { ...calcium, reportId: ids.first, status: "risk", value: 14 },
    { ...calcium, reportId: ids.second, status: "watch", value: 8.5 },
  );
  const { body } = await json(`/compare?a=${ids.first}&b=${ids.second}`);
  expect(body.summary).toMatchObject({ improved: 0, worsened: 1 });
});

test("a withheld calculated ratio remains a baseline for Trends and Compare", async () => {
  const base = { markerKey: "tg_hdl_ratio", unit: "ratio", calibratedHigh: 2 };
  store.rows.length = 0;
  store.rows.push(
    { ...base, reportId: ids.first, value: 1.5, status: null },
    { ...base, reportId: ids.second, value: 3, status: "risk" },
  );
  const trend = await json(`/trends/tg_hdl_ratio?profileId=${ids.profile}`);
  expect(trend.body).toMatchObject({
    direction: "worsening",
    points: [{ status: "unknown", calibratedRange: null }, { status: "risk" }],
  });
  const { body } = await json(`/compare?a=${ids.first}&b=${ids.second}`);
  expect(body.groups).toMatchObject([
    { rows: [{ statusA: "unknown", verdictChange: "worsened" }] },
  ]);
});

test("a withheld latest ratio cannot improve the trend or comparison", async () => {
  const ratio = { markerKey: "tg_hdl_ratio", unit: "ratio", calibratedHigh: 2 };
  store.rows.length = 0;
  store.rows.push(
    { ...ratio, reportId: ids.first, value: 3, status: "risk" },
    { ...ratio, reportId: ids.second, value: 1.5, status: null },
  );
  const trend = await json(`/trends/tg_hdl_ratio?profileId=${ids.profile}`);
  expect(trend.body).toMatchObject({ direction: "stable", latestStatus: "unknown" });
  const { body } = await json(`/compare?a=${ids.first}&b=${ids.second}`);
  expect(body.groups).toMatchObject([{ rows: [{ statusB: "unknown", verdictChange: "same" }] }]);
});

test("a withheld baseline cannot imply improvement when the BMI range narrows", async () => {
  const bmi = { markerKey: "bmi", unit: "kg/m²", calibratedLow: 18.5 };
  store.rows.length = 0;
  store.rows.push(
    { ...bmi, reportId: ids.first, value: 24.5, status: null, calibratedHigh: 24.9 },
    { ...bmi, reportId: ids.second, value: 23.5, status: "watch", calibratedHigh: 22.9 },
  );
  const trend = await json(`/trends/bmi?profileId=${ids.profile}`);
  expect(trend.body).toMatchObject({ direction: "stable", latestStatus: "watch" });
});

test.each([
  ["calcium", "mg/dL", "mg/dL", 14, 5.5, 8.6, 10.2],
  ["hemoglobin", "g/dL", "gm%", 9, 7, 12, 16],
] as const)(
  "compare preserves worsening %s at equal status",
  async (markerKey, unit, next, from, to, calibratedLow, calibratedHigh) => {
    const row = { markerKey, calibratedLow, calibratedHigh, status: "risk" as const };
    store.rows.length = 0;
    store.rows.push(
      { ...row, reportId: ids.first, value: from, unit },
      { ...row, reportId: ids.second, value: to, unit: next },
    );
    const { body } = await json(`/compare?a=${ids.first}&b=${ids.second}`);
    expect(body.summary).toMatchObject({ same: 0, worsened: 1 });
  },
);

test.each([
  ["hemoglobin", "g/dL", "gm%"],
  ["hemoglobin", "gms%", "g/dL"],
  ["esr", "mm/1st hour", "mm/hr"],
])("compare and export use assessed %s values across %s and %s", async (markerKey, a, b) => {
  const earlier = {
    reportId: ids.first,
    markerKey,
    unit: a,
    value: 14,
    status: "optimal" as const,
  };
  store.rows.length = 0;
  store.rows.push(earlier, {
    reportId: ids.second,
    markerKey,
    unit: b,
    value: 12,
    status: "watch",
  });
  const compare = async () => (await json(`/compare?a=${ids.first}&b=${ids.second}`)).body.groups;
  const previous = async () => (await json(`/compare/earlier?reportId=${ids.second}`)).body;
  expect(await compare()).toMatchObject([
    { rows: [{ unit: b, valueA: 14, valueB: 12, change: { absolute: -2 } }] },
  ]);
  expect(await previous()).toMatchObject([{ markerKey, value: 14 }]);
  store.rows[0] = { ...earlier, value: 1, status: null };
  expect(await compare()).toMatchObject([{ rows: [{ valueA: null, change: null }] }]);
  expect(await previous()).toEqual([]);
  expect((await json(`/trends/${markerKey}?profileId=${ids.profile}`)).body).toMatchObject({
    change: null,
    points: [{ value: 12 }],
  });
});

test("an unchecked gm% baseline keeps the warning without a numeric comparison", async () => {
  const markerKey = "hemoglobin";
  store.rows.length = 0;
  store.rows.push(
    { markerKey, reportId: ids.first, unit: "gm%", value: 14, status: null },
    {
      markerKey,
      reportId: ids.second,
      unit: "g/dL",
      value: 7,
      status: "risk",
      calibratedLow: 12,
      calibratedHigh: 16,
    },
  );
  const { body } = await json(`/compare?a=${ids.first}&b=${ids.second}`);
  expect(body.groups).toMatchObject([
    { rows: [{ valueA: null, change: null, statusA: "unknown", verdictChange: "worsened" }] },
  ]);
  expect(body.groups).toMatchObject([{ rows: [{ comparisonUnchecked: true }] }]);
  expect((await json(`/compare/earlier?reportId=${ids.second}`)).body).toEqual([]);
});

test("a gm% trend keeps the change but cannot claim improvement from possible fluid", async () => {
  const hb = { markerKey: "hemoglobin", unit: "gm%" };
  store.rows.length = 0;
  store.rows.push(
    { ...hb, reportId: ids.first, value: 21, status: null },
    {
      ...hb,
      reportId: ids.second,
      value: 18,
      status: "watch",
      calibratedLow: 13,
      calibratedHigh: 16.5,
    },
  );
  const trend = async () => (await json(`/trends/hemoglobin?profileId=${ids.profile}`)).body;
  expect(await trend()).toMatchObject({
    direction: "stable",
    change: { absolute: -3 },
    points: [{ value: 21 }, { value: 18 }],
  });
  const previous = await json(`/compare/earlier?reportId=${ids.second}`);
  expect(previous.body).toMatchObject([{ markerKey: "hemoglobin", value: 21 }]);
  store.rows[0]!.value = 14;
  expect(await trend()).toMatchObject({ direction: "worsening" });
});

function expectComparisonFlag(row: object, unchecked: boolean) {
  if (unchecked) expect.soft(row).toHaveProperty("comparisonUnchecked", true);
  else expect.soft(row).not.toHaveProperty("comparisonUnchecked");
}

test.each([
  ["equal gm%", "hemoglobin", "gm%", "gm%", 21, 8, null, "risk", null, true, true, 21],
  ["canonical Hb", "hemoglobin", "g/dL", "g/dL", 21, 8, null, "risk", null, true, true, 21],
  ["converted Hb", "hemoglobin", "g/L", "g/dL", 210, 8, null, "risk", null, false, true, 21],
  ["ESR", "esr", "mm/hr", "mm/hr", 10, 35, null, "risk", null, true, true, 10],
  ["latest unchecked", "hemoglobin", "g/dL", "g/dL", 14, 8, "optimal", null, null, true, true, 14],
  ["both unchecked", "hemoglobin", "g/dL", "g/dL", 21, 8, null, null, null, true, true, 21],
  ["one bound", "hemoglobin", "g/dL", "g/dL", 14, 8, null, "risk", 13, false, false, 14],
  ["assessed Hb", "hemoglobin", "g/dL", "g/dL", 14, 8, "optimal", "risk", null, false, false, 14],
  ["LDL", "ldl_cholesterol", "mg/dL", "mg/dL", 120, 160, null, "risk", null, false, false, 120],
  ["derived", "tg_hdl_ratio", "ratio", "ratio", 1.5, 3, null, "risk", null, false, false, 1.5],
] as const)(
  "%s flags only the comparisons that use an unchecked endpoint",
  async (
    _,
    markerKey,
    unitA,
    unitB,
    valueA,
    valueB,
    statusA,
    statusB,
    low,
    trendFlag,
    compareFlag,
    baseline,
  ) => {
    store.rows.length = 0;
    store.rows.push(
      {
        markerKey,
        reportId: ids.first,
        value: valueA,
        unit: unitA,
        status: statusA,
        calibratedLow: low,
      },
      {
        markerKey,
        reportId: ids.second,
        value: valueB,
        unit: unitB,
        status: statusB,
        calibratedLow: statusB && markerKey === "hemoglobin" ? 13 : null,
        calibratedHigh: statusB ? (markerKey === "hemoglobin" ? 16.5 : 15) : null,
      },
    );
    const [detail, list, compare, earlier] = await Promise.all([
      json(`/trends/${markerKey}?profileId=${ids.profile}`),
      json(`/trends?profileId=${ids.profile}`),
      json(`/compare?a=${ids.first}&b=${ids.second}`),
      json(`/compare/earlier?reportId=${ids.second}`),
    ]);
    expect([detail.status, list.status, compare.status, earlier.status]).toEqual([
      200, 200, 200, 200,
    ]);
    expect(detail.body.change).toEqual(
      unitA === unitB
        ? {
            absolute: valueB - baseline,
            percent: Number((((valueB - baseline) / baseline) * 100).toFixed(1)),
          }
        : null,
    );
    expectComparisonFlag(detail.body, trendFlag);
    if (unitA === unitB) expect(list.body.markers).toEqual([detail.body]);
    else expect(list.body.markers).toEqual([]);
    expect(compare.body.groups).toMatchObject([
      { rows: [{ valueA: baseline, valueB, change: { absolute: valueB - baseline } }] },
    ]);
    const [group] = compare.body.groups as { rows: object[] }[];
    expectComparisonFlag(group!.rows[0]!, compareFlag);
    expect(earlier.body).toMatchObject([{ reportId: ids.first, value: baseline }]);
    expectComparisonFlag((earlier.body as unknown as object[])[0]!, compareFlag);
  },
);

test.each([false, true])(
  "ESR ignores an unselected same-day upload after the baseline: %s",
  async (laterUpload) => {
    const date = "2025-01-10";
    store.reports.push({
      id: ids.third,
      profileId: ids.profile,
      collectedAt: date,
      createdAt: new Date(laterUpload ? `${date}T12:00:00Z` : "2025-01-09T12:00:00Z"),
    });
    const esr = { markerKey: "esr", unit: "mm/hr", calibratedHigh: 15 };
    store.rows.length = 0;
    store.rows.push(
      { ...esr, reportId: ids.first, value: 25, status: "risk" },
      {
        markerKey: "esr",
        reportId: ids.third,
        value: 10,
        unit: laterUpload ? "mm/h" : "mm/hr",
        status: null,
      },
      { ...esr, reportId: ids.second, value: 35, status: "risk" },
    );
    const detail = await json(`/trends/esr?profileId=${ids.profile}`);
    expect(detail.body).toMatchObject({
      points: [
        { reportId: ids.first, value: 25 },
        { reportId: ids.second, value: 35 },
      ],
      change: { absolute: 10, percent: 40 },
    });
    expectComparisonFlag(detail.body, false);
  },
);

test("explicit Compare flags an unchecked same-day report selected as the baseline", async () => {
  const date = store.reports[0]!.collectedAt;
  store.reports[1]!.collectedAt = date;
  store.reports[1]!.createdAt = new Date(`${date}T12:00:00Z`);
  const hb = { markerKey: "hemoglobin", unit: "gm%" };
  store.rows.length = 0;
  store.rows.push(
    { ...hb, reportId: ids.first, value: 21, status: null },
    { ...hb, reportId: ids.second, value: 8, status: "risk", calibratedLow: 13 },
  );
  const [compare, earlier] = await Promise.all([
    json(`/compare?a=${ids.second}&b=${ids.first}`),
    json(`/compare/earlier?reportId=${ids.second}`),
  ]);
  expect(compare.body.groups).toMatchObject([
    { rows: [{ valueA: 21, valueB: 8, change: { absolute: -13, percent: -61.9 } }] },
  ]);
  const [group] = compare.body.groups as { rows: object[] }[];
  expectComparisonFlag(group!.rows[0]!, true);
  expect(earlier.body).toEqual([]);
});

test("attention flags the selected unknown baseline without changing the warning", async () => {
  const hb = { markerKey: "hemoglobin", unit: "g/dL" };
  store.rows.length = 0;
  store.rows.push(
    { ...hb, reportId: ids.first, value: 21, status: "unknown" },
    { ...hb, reportId: ids.second, value: 8, status: "risk", calibratedLow: 13 },
  );
  const list = await json(`/trends?profileId=${ids.profile}`);
  expect(list.body.attention).toMatchObject([
    { group: "risk", direction: "worsening", previous: { reportId: ids.first, value: 21 } },
  ]);
  expectComparisonFlag((list.body.attention as object[])[0]!, true);
  store.rows.push({ ...store.rows[0]!, calibratedHigh: 16.5 });
  const assessed = await json(`/trends?profileId=${ids.profile}`);
  expectComparisonFlag((assessed.body.attention as object[])[0]!, false);
});

test.each([
  ["mm/hr", "mm/h"],
  ["mm/h", "mm/hr"],
])("ESR cannot improve across an unchecked %s omitted from a %s trend", async (unit, latest) => {
  store.reports.push({ id: ids.third, profileId: ids.profile, collectedAt: "2025-10-10" });
  const reading = (reportId: string, value: number, spelling: string, ranged: boolean) => {
    const result = runEngine({
      profile: { ageYears: 35, sex: "other", ancestry: "unknown" },
      values: [
        {
          rawName: "ESR",
          value,
          unit: spelling,
          ...(ranged && { labLow: 0, labHigh: 15, flag: "low" as const }),
        },
      ],
    }).markers[0]!;
    return {
      reportId,
      markerKey: result.markerKey,
      value,
      unit: result.unit,
      status: result.status === "unknown" ? null : result.status,
      calibratedLow: result.calibrated?.optimalLow ?? null,
      calibratedHigh: result.calibrated?.optimalHigh ?? null,
    };
  };
  store.rows.length = 0;
  store.rows.push(
    reading(ids.first, 25, unit, true),
    reading(ids.second, 10, unit, false),
    reading(ids.third, 5, latest, true),
  );
  const trend = async () => (await json(`/trends/esr?profileId=${ids.profile}`)).body;
  const assessed = await trend();
  expect(assessed).toMatchObject({
    direction: "stable",
    points: [{ value: 25 }, { value: 5 }],
    change: { absolute: -20 },
  });
  expectComparisonFlag(assessed, false);
  store.rows[2] = reading(ids.third, 5, unit, true);
  expect(await trend()).toMatchObject({
    direction: "stable",
    points: [{ value: 25 }, { value: 10 }, { value: 5 }],
  });
  store.rows[2] = reading(ids.third, 35, latest, true);
  expect(await trend()).toMatchObject({ direction: "worsening" });
  store.rows.splice(1, 1);
  store.rows[1] = reading(ids.third, 20, latest, true);
  expect(await trend()).toMatchObject({ direction: "improving" });
});

test("an unchecked upload after the same-day ESR baseline blocks an improving trend", async () => {
  const date = "2025-01-10";
  const extra = { id: ids.third, profileId: ids.profile, collectedAt: date };
  store.reports.push(extra);
  const esr = { markerKey: "esr", unit: "mm/hr", calibratedLow: 0, calibratedHigh: 15 };
  store.rows.length = 0;
  store.rows.push(
    { ...esr, reportId: ids.first, value: 25, status: "risk" },
    { markerKey: "esr", reportId: ids.third, value: 10, unit: "mm/h", status: null },
    { ...esr, reportId: ids.second, value: 5, status: "optimal" },
  );
  const trend = async () => (await json(`/trends/esr?profileId=${ids.profile}`)).body;
  expect(await trend()).toMatchObject({
    direction: "stable",
    points: [{ value: 25 }, { value: 5 }],
    change: { absolute: -20 },
  });
  store.reports.pop();
  store.reports.unshift(extra);
  expect(await trend()).toMatchObject({ direction: "improving" });
});

test.each(["wbc_count", "neutrophils_abs"])(
  "a held %s cannot improve on the trend page or in the list",
  async (markerKey) => {
    const base = { markerKey, unit: "10^3/µL", calibratedLow: 4, calibratedHigh: 11 };
    store.rows.length = 0;
    store.rows.push(
      { ...base, reportId: ids.first, value: 20, status: "risk" },
      { ...base, reportId: ids.second, value: 8, status: null },
    );
    const expected = { markerKey, direction: "stable", latestStatus: "unknown" };
    const detail = await json(`/trends/${markerKey}?profileId=${ids.profile}`);
    expect(detail.body).toMatchObject(expected);
    expect((await json(`/trends?profileId=${ids.profile}`)).body.markers).toMatchObject([expected]);
  },
);

test.each([
  { values: [72, 150], primary: 72, status: "optimal", direction: "stable" },
  { values: [150, 72], primary: 150, status: "risk", direction: "improving" },
] as const)("$values keeps the first reading in Trends and Compare", async (row) => {
  const { values, primary, status, direction } = row;
  store.rows.push(
    ...values.map((value) => ({
      markerKey: "heart_rate",
      unit: "bpm",
      reportId: ids.first,
      value,
      status: value === 150 ? ("risk" as const) : ("optimal" as const),
    })),
    {
      markerKey: "heart_rate",
      unit: "bpm",
      reportId: ids.second,
      value: 72,
      status: "optimal",
      calibratedLow: 60,
      calibratedHigh: 100,
    },
  );
  const detail = (await json(`/trends/heart_rate?profileId=${ids.profile}`)).body;
  const [point] = detail.points as { conflict?: unknown }[];
  expect(point).toMatchObject({ reportId: ids.first, value: primary, status, sameDay: [] });
  expect(detail.direction).toBe(direction);
  expect(detail.conflicting).toBeUndefined();
  expect(detail.conflictDirection).toBeNull();
  expect(point?.conflict).toEqual({
    unit: "bpm",
    readings: [
      {
        reportId: ids.first,
        value: values[1],
        unit: "bpm",
        status: status === "optimal" ? "risk" : "optimal",
        labName: "Lab",
      },
    ],
  });

  const comparison = (await json(`/compare?a=${ids.first}&b=${ids.second}`)).body;
  const rows = (comparison.groups as { rows: { markerKey: string }[] }[]).flatMap(
    (group) => group.rows,
  );
  expect(rows.find(({ markerKey }) => markerKey === "heart_rate")).toMatchObject({
    valueA: primary,
    valueB: 72,
    verdictChange: status === "optimal" ? "same" : "improved",
  });
  const earlier = await json(`/compare/earlier?reportId=${ids.second}`);
  expect(earlier.body).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ markerKey: "heart_rate", reportId: ids.first, value: primary }),
    ]),
  );
});

test.each([
  { unit: "bpm", status: "risk", primary: 72, primaryStatus: "optimal", conflict: true },
  { unit: "bpm", status: "risk", primary: 105, primaryStatus: "watch", conflict: true },
  { unit: "Hz", status: "risk", primary: 72, primaryStatus: "optimal", conflict: false },
  { unit: "bpm", status: null, primary: 72, primaryStatus: "optimal", conflict: false },
] as const)("$status in $unit against $primaryStatus has conflict $conflict", async (row) => {
  const { unit, status, primary, primaryStatus, conflict } = row;
  store.reports.push({
    id: ids.third,
    profileId: ids.profile,
    collectedAt: "2025-07-10",
    createdAt: new Date("2025-07-10T10:00:00Z"),
  });
  const marker = { markerKey: "heart_rate", unit: "bpm" };
  store.rows.push(
    { ...marker, reportId: ids.first, value: 150, status: "risk" },
    { ...marker, reportId: ids.second, value: 150, unit, status },
    { ...marker, reportId: ids.third, value: primary, status: primaryStatus },
  );
  const { body } = await json(`/trends/heart_rate?profileId=${ids.profile}`);
  const point = (body.points as { conflict?: unknown }[]).at(-1);
  expect(point).toMatchObject({
    reportId: ids.third,
    value: primary,
    status: primaryStatus,
    sameDay:
      unit === "bpm"
        ? [{ reportId: ids.second, value: 150, labName: "Lab", status: status ?? "unknown" }]
        : [],
  });
  expect(body.conflicting).toBe(conflict ? true : undefined);
  if (conflict) {
    expect(point?.conflict).toEqual({
      unit: "bpm",
      readings: [{ reportId: ids.second, value: 150, unit, status, labName: "Lab" }],
    });
  } else {
    expect(point?.conflict).toBeUndefined();
  }
});

test.each([false, true])("text-only detail requires opt-in, multiple reports %s", async (split) => {
  const date = "2025-07-10";
  const reportId = split ? ids.third : ids.second;
  if (split) store.reports.push({ id: ids.third, profileId: ids.profile, collectedAt: date });
  const listUrl = `/trends?profileId=${ids.profile}`;
  const detailUrl = `/trends/hbsag?profileId=${ids.profile}`;
  const baseList = await json(listUrl);
  const baseDetail = await json(detailUrl);
  const marker = { markerKey: "hbsag", value: null, unit: null };
  const negative = {
    reportId: ids.second,
    valueText: "Negative",
    status: "optimal",
    labName: "Lab A",
  } as const;
  const positive = { reportId, valueText: " Positive ", status: "risk", labName: "Lab B" } as const;
  store.rows.push(
    { ...marker, ...negative },
    { ...marker, ...positive },
    { ...marker, ...positive, labName: " lab   b " },
    { ...marker, ...positive, valueText: "Trace", status: null },
  );

  expect(await json(detailUrl)).toEqual(baseDetail);
  expect(baseDetail.status).toBe(404);
  const detail = await json(`${detailUrl}&textConflicts=1`);
  expect(detail.status).toBe(200);
  expect(detail.body).toMatchObject({
    markerKey: "hbsag",
    category: "other",
    points: [],
    unit: null,
    labCount: 0,
    latestStatus: "unknown",
    change: null,
    direction: "stable",
    calibratedRange: null,
    suggestion: null,
    conflicting: true,
    textConflicts: [{ date, readings: [], textReadings: [negative, positive] }],
  });
  const { body } = await json(listUrl);
  const { textConflictMarkers, latestConflictKeys, conflictCategories, ...legacy } = body;
  expect(textConflictMarkers).toEqual([detail.body]);
  expect(latestConflictKeys).toEqual(["hbsag"]);
  expect(conflictCategories).toMatchObject([{ key: "other" }]);
  expect(legacy).toEqual(baseList.body);

  store.rows.splice(-3, 2);
  expect(await json(`${detailUrl}&textConflicts=1`)).toEqual(baseDetail);
});

test.each([
  ["en", "The latest readings do not agree."],
  ["hi", "सबसे नई रीडिंग अलग हैं।"],
])(
  "a later text conflict in %s leaves the earlier unassessed chart point intact",
  async (locale, disagreement) => {
    const markerKey = "hbsag";
    const marker = { markerKey, unit: null };
    store.rows.push({ ...marker, reportId: ids.first, value: 2, status: null });
    const url = `/trends/${markerKey}?profileId=${ids.profile}`;
    const base = await json(url, "alice", locale);
    store.rows.push(
      { ...marker, reportId: ids.second, value: null, valueText: "Negative", status: "optimal" },
      { ...marker, reportId: ids.second, value: null, valueText: "Positive", status: "risk" },
    );

    const detail = await json(url, "alice", locale);
    const { textConflicts, conflicting, conflictSuggestion, ...legacy } = detail.body;
    expect(legacy).toEqual(base.body);
    expect(legacy.points).toMatchObject([{ value: 2, status: "unknown", sameDay: [] }]);
    expect(conflicting).toBe(true);
    expect(conflictSuggestion).toContain(disagreement);
    expect(textConflicts).toMatchObject([{ date: "2025-07-10", readings: [] }]);
    const list = await json(`/trends?profileId=${ids.profile}`, "alice", locale);
    expect(list.body.textConflictMarkers).toEqual([detail.body]);
  },
);

test.each([false, true])(
  "mixed evidence keeps both watch dates and existing worsening %s",
  async (worsening) => {
    const markerKey = worsening ? "hdl_cholesterol" : "ldl_cholesterol";
    const url = `/trends/${markerKey}?profileId=${ids.profile}`;
    const listUrl = `/trends?profileId=${ids.profile}`;
    const base = (await json(url)).body;
    const baseList = (await json(listUrl)).body;
    const row = { markerKey, value: null, valueText: "  Result  ", unit: "text" };
    store.rows.push(
      { ...row, reportId: ids.first, status: "watch" },
      { ...row, reportId: ids.second, status: "risk" },
    );
    const { body } = await json(url);
    const { textConflicts, conflicting, conflictDirection, conflictSuggestion, ...legacy } = body;
    const dates = ["2025-01-10", "2025-07-10"];
    const days = ([ids.first, ids.second] as const).map((reportId, index) => ({
      date: dates[index],
      readings: [expect.objectContaining({ reportId, unit: "mg/dL", value: expect.any(Number) })],
      textReadings: [
        { reportId, valueText: row.valueText, status: index ? "risk" : "watch", labName: "Lab" },
      ],
    }));
    expect(textConflicts).toMatchObject(days);
    expect(conflicting).toBe(true);
    expect(conflictDirection).toBeNull();
    expect(conflictSuggestion).toContain("Ask your doctor which reading to use");
    if (worsening) {
      expect(legacy).toEqual(base);
      expect(conflictSuggestion).toContain(base.suggestion);
    } else {
      expect(base.direction).toBe("improving");
      expect(legacy.direction).toBe("stable");
      expect(legacy.suggestion).not.toContain("moves toward");
      expect({ ...legacy, suggestion: base.suggestion, direction: base.direction }).toEqual(base);
    }
    const list = (await json(listUrl)).body;
    expect(list.markers).toContainEqual(body);
    const watch = baseList.attention as { markerKey: string; direction: string }[];
    expect(watch.find((item) => item.markerKey === markerKey)?.direction).toBe(
      worsening ? "worsening" : "improving",
    );
    expect(list.attention).toEqual(
      watch.map((item) =>
        item.markerKey === markerKey && item.direction === "improving"
          ? { ...item, direction: "stable" }
          : item,
      ),
    );
    expect(list.attentionConflicts).toMatchObject([
      { markerKey, current: days[1], previous: days[0] },
    ]);
    expect(list).not.toHaveProperty("textConflictMarkers");
  },
);

test("a clean newer text day leaves a disputed numeric baseline visible", async () => {
  const markerKey = "ldl_cholesterol";
  const marker = { markerKey, value: null, valueText: "Result", unit: null };
  store.reports.push({ id: ids.third, profileId: ids.profile, collectedAt: "2025-09-10" });
  store.rows.push(
    { ...marker, reportId: ids.first, status: "optimal" },
    { ...marker, reportId: ids.third, status: "watch" },
  );
  const list = (await json(`/trends?profileId=${ids.profile}`)).body;
  expect(list).not.toHaveProperty("latestConflictKeys");
  expect(list.markers).toContainEqual(
    expect.objectContaining({
      markerKey,
      conflictDirection: null,
      direction: "stable",
      textConflicts: [expect.objectContaining({ date: "2025-01-10" })],
    }),
  );
  expect(list.attentionConflicts).toMatchObject([{ markerKey, previous: { date: "2025-01-10" } }]);
  expect((list.attentionConflicts as object[])[0]).not.toHaveProperty("current");
});

test("a numeric-only Watch disagreement keeps the improving row", async () => {
  const markerKey = "ldl_cholesterol";
  const url = `/trends?profileId=${ids.profile}`;
  const before = (await json(url)).body;
  store.rows.unshift({
    markerKey,
    reportId: ids.second,
    value: 80,
    status: "optimal",
    unit: "mg/dL",
  });
  const { body } = await json(url);
  expect(body.attention).toEqual(before.attention);
  expect(body.attention).toContainEqual(
    expect.objectContaining({ markerKey, direction: "improving" }),
  );
  expect(body.attentionConflicts).toEqual([
    {
      markerKey,
      current: {
        date: "2025-07-10",
        readings: [
          { reportId: ids.second, value: 80, status: "optimal", unit: "mg/dL", labName: "Lab" },
          { reportId: ids.second, value: 120, status: "watch", unit: "mg/dL", labName: "Lab" },
        ],
      },
    },
  ]);
});

const disputedVitaminDLocales = [
  {
    locale: "en",
    earlier: "The earlier readings do not agree.",
    precaution: "Do not start a supplement on your own.",
    supplement: "Ask if a supplement",
  },
  {
    locale: "hi",
    earlier: "पहले की रीडिंग अलग हैं।",
    precaution: "अपने आप सप्लीमेंट शुरू न करें।",
    supplement: "के लिए सप्लीमेंट आपके लिए ठीक है",
  },
] as const;

test.each(disputedVitaminDLocales)(
  "a clean newer text day in $locale keeps the precaution for a disputed low number",
  async ({ locale, earlier, precaution, supplement }) => {
    const markerKey = "vitamin_d";
    const marker = { markerKey, unit: "ng/mL", calibratedLow: 30, calibratedHigh: 100 };
    const text = {
      markerKey,
      value: null,
      valueText: "Normal",
      unit: null,
      status: "optimal" as const,
    };
    const url = `/trends/${markerKey}?profileId=${ids.profile}`;
    store.rows.push(
      { ...marker, reportId: ids.first, value: 20, status: "watch" },
      { ...marker, reportId: ids.second, value: 10, status: "risk" },
    );
    expect((await json(url, "alice", locale)).body.suggestion).toContain(supplement);

    store.reports.push({ id: ids.third, profileId: ids.profile, collectedAt: "2025-09-10" });
    store.rows.push({ ...text, reportId: ids.second }, { ...text, reportId: ids.third });
    const { body } = await json(url, "alice", locale);
    expect(body.direction).toBe("worsening");
    expect(body).not.toHaveProperty("conflicting");
    expect(body.conflictDirection).toBeNull();
    expect(body.suggestion).toContain(precaution);
    expect(body.conflictSuggestion).toContain(precaution);
    expect(body.conflictSuggestion).toContain(earlier);
    expect(body.suggestion).not.toContain(supplement);
    expect(body.conflictSuggestion).not.toContain(supplement);
  },
);

const disputedOnlyReadingCases = disputedVitaminDLocales.flatMap((copy) =>
  ([undefined, "optimal", null] as const).flatMap((newerStatus) =>
    [false, true].map((textFirst) => ({ ...copy, newerStatus, textFirst })),
  ),
);

test.each(disputedOnlyReadingCases)(
  "disputed only reading in $locale, newer status $newerStatus, text first $textFirst",
  async ({ locale, earlier, precaution, supplement, newerStatus, textFirst }) => {
    const markerKey = "vitamin_d";
    const reportId = ids.second;
    const date = "2025-02-10";
    store.reports.splice(0, store.reports.length, {
      id: reportId,
      profileId: ids.profile,
      collectedAt: date,
    });
    const normal = {
      markerKey,
      reportId,
      value: null,
      valueText: "Normal",
      unit: null,
      status: "optimal",
    } as const;
    const low = {
      markerKey,
      reportId,
      value: 10,
      unit: "ng/mL",
      status: "risk",
      calibratedLow: 30,
      calibratedHigh: 100,
    } as const;
    store.rows.push(...(textFirst ? [normal, low] : [low, normal]));
    if (newerStatus !== undefined) {
      store.reports.push({ id: ids.third, profileId: ids.profile, collectedAt: "2025-03-10" });
      store.rows.push({
        ...normal,
        reportId: ids.third,
        status: newerStatus,
        valueText: newerStatus ? "Normal" : "Indeterminate",
      });
    }

    const url = `/trends/${markerKey}?profileId=${ids.profile}`;
    expect((await json(url, "alice", locale)).status).toBe(textFirst ? 404 : 200);
    const { status, body } = await json(`${url}&textConflicts=1`, "alice", locale);
    const list = (await json(`/trends?profileId=${ids.profile}`, "alice", locale)).body;
    expect(status).toBe(200);
    expect(list.textConflictMarkers).toEqual([body]);
    expect(body.points).toMatchObject(textFirst ? [] : [{ value: 10 }]);
    expect(body.suggestion).toBe(textFirst ? null : `${precaution} ${doctorLine[locale]}`);
    expect(body.textConflicts).toMatchObject([
      {
        date,
        readings: [{ reportId, value: 10, status: "risk" }],
        textReadings: [{ reportId, valueText: "Normal", status: "optimal" }],
      },
    ]);
    expect(body.conflictSuggestion).toContain(precaution);
    expect(body.conflictSuggestion).not.toContain(supplement);
    if (newerStatus !== undefined) expect(body.conflictSuggestion).toContain(earlier);
  },
);

const disputedLowCases = ["two dates", "clean March", "unassessed March", "four dates"] as const;
const disputedLowOrders = disputedVitaminDLocales.flatMap((copy) =>
  disputedLowCases.flatMap((scenario) =>
    [false, true].map((textFirst) => ({ ...copy, scenario, textFirst })),
  ),
);

test.each(disputedLowOrders)(
  "$scenario in $locale keeps the low vitamin D precaution, text first $textFirst",
  async ({ locale, earlier, precaution, supplement, scenario, textFirst }) => {
    const markerKey = "vitamin_d";
    const marker = { markerKey, unit: "ng/mL", calibratedLow: 30, calibratedHigh: 100 };
    const text = {
      markerKey,
      value: null,
      valueText: "Normal",
      unit: null,
      status: "optimal" as const,
    };
    const fourDates = scenario === "four dates";
    store.reports[1]!.collectedAt = "2025-02-10";
    if (fourDates) {
      store.reports.push({ id: ids.third, profileId: ids.profile, collectedAt: "2025-03-10" });
      store.rows.push(
        { ...marker, reportId: ids.first, value: 40, status: "optimal" },
        { ...text, reportId: ids.first, valueText: "High", status: "risk" },
      );
    }
    store.rows.push({
      ...marker,
      reportId: fourDates ? ids.second : ids.first,
      value: 20,
      status: "watch",
    });
    const reportId = fourDates ? ids.third : ids.second;
    const low = { ...marker, reportId, value: 10, status: "risk" } as const;
    const normal = { ...text, reportId };
    store.rows.push(...(textFirst ? [normal, low] : [low, normal]));
    if (scenario !== "two dates") {
      const id = fourDates ? "0b4c2a51-5555-4e0f-9a51-6f2b8c1d0e05" : ids.third;
      const collectedAt = fourDates ? "2025-04-10" : "2025-03-10";
      store.reports.push({ id, profileId: ids.profile, collectedAt });
      store.rows.push(
        scenario === "unassessed March"
          ? { ...text, reportId: id, valueText: "Indeterminate", status: null }
          : { ...text, reportId: id },
      );
    }

    const url = `/trends/${markerKey}?profileId=${ids.profile}`;
    const { status, body } = await json(url, "alice", locale);
    const values = fourDates ? [40, 20] : [20];
    if (!textFirst) values.push(10);
    expect(status).toBe(200);
    expect(body.points).toMatchObject(values.map((value) => ({ value })));
    const caution = `${precaution} ${doctorLine[locale]}`;
    expect(body.suggestion).toBe(caution);
    expect(body.conflictSuggestion).toContain(caution);
    expect(body.conflictSuggestion).not.toContain(supplement);
    if (scenario !== "two dates") expect(body.conflictSuggestion).toContain(earlier);
  },
);

test("a newer clean text result still replaces the optimal suggestion", async () => {
  const markerKey = "vitamin_d";
  const marker = { markerKey, unit: "ng/mL", calibratedLow: 30, calibratedHigh: 100 };
  const text = {
    markerKey,
    value: null,
    valueText: "Normal",
    unit: null,
    status: "optimal" as const,
  };
  const url = `/trends/${markerKey}?profileId=${ids.profile}`;
  store.rows.push({ ...marker, reportId: ids.first, value: 40, status: "optimal" });
  expect((await json(url)).body.suggestion).toContain("Keep your current habits");
  store.reports.push({ id: ids.third, profileId: ids.profile, collectedAt: "2025-09-10" });
  store.rows.push(
    { ...text, reportId: ids.second },
    { ...marker, reportId: ids.second, value: 10, status: "risk" },
    { ...text, reportId: ids.third },
  );
  const { body } = await json(url);
  expect(body.latestStatus).toBe("optimal");
  expect(body.suggestion).toBeNull();
  expect(body.conflictSuggestion).toContain("The earlier readings do not agree.");
  expect(body.conflictSuggestion).toContain(doctorLine.en);
});

test("an existing numeric conflict marker keeps its array and both kinds of evidence", async () => {
  const marker = { markerKey: "heart_rate", reportId: ids.second, unit: "bpm" };
  store.rows.push(
    { ...marker, value: 72, status: "optimal" },
    { ...marker, value: 150, status: "risk" },
  );
  const url = `/trends?profileId=${ids.profile}`;
  const before = (await json(url)).body.conflictMarkers as { points: unknown[] }[];
  store.rows.push({ ...marker, value: null, valueText: "Borderline", status: "watch" });
  const { body } = await json(url);
  expect(body).not.toHaveProperty("textConflictMarkers");
  expect(body.conflictMarkers).toMatchObject([
    {
      points: before[0]!.points,
      textConflicts: [
        {
          date: "2025-07-10",
          readings: [{ value: 72 }, { value: 150 }],
          textReadings: [{ valueText: "Borderline", status: "watch" }],
        },
      ],
    },
  ]);
});

test("Trends adds a single-day conflict without changing the legacy markers", async () => {
  const row = { markerKey: "heart_rate", reportId: ids.second, unit: "bpm" };
  store.rows.push({ ...row, value: 72, status: "optimal" });
  const base = (await json(`/trends?profileId=${ids.profile}`)).body;
  store.rows.push({ ...row, value: 150, status: "risk" });
  const { body } = await json(`/trends?profileId=${ids.profile}`);
  expect(body.markers).toEqual(base.markers);
  expect(body.categories).toEqual(base.categories);
  expect(body.conflictMarkers).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        markerKey: "heart_rate",
        conflicting: true,
        suggestion: expect.stringContaining("Keep your current habits"),
        conflictSuggestion: expect.stringContaining("Ask your doctor which reading to use"),
        points: [
          expect.objectContaining({
            value: 72,
            status: "optimal",
            conflict: {
              unit: "bpm",
              readings: [
                { reportId: ids.second, value: 150, unit: "bpm", status: "risk", labName: "Lab" },
              ],
            },
          }),
        ],
      }),
    ]),
  );
});

test.each([
  { study: "alternative", performedAt: "2025-07-09", conflict: false },
  { study: "alternative", performedAt: "2025-07-10", conflict: true },
  { study: "primary", performedAt: "2025-07-09", conflict: false },
  { study: "primary", performedAt: "2025-07-10", conflict: true },
  { study: "primary", performedAt: null, conflict: true },
])("a $study study dated $performedAt has conflict $conflict", async (row) => {
  const { study, performedAt, conflict } = row;
  store.reports.push({
    id: ids.third,
    profileId: ids.profile,
    collectedAt: "2025-07-10",
    createdAt: new Date("2025-07-10T12:00:00Z"),
  });
  const marker = { markerKey: "heart_rate", unit: "bpm" };
  const timing = { source: "study" as const, performedAt };
  store.rows.push(
    {
      ...marker,
      reportId: ids.second,
      value: 105,
      status: "watch",
      ...(study === "alternative" && timing),
    },
    {
      ...marker,
      reportId: ids.third,
      value: 72,
      status: "optimal",
      ...(study === "primary" && timing),
    },
  );
  const { body } = await json(`/trends/heart_rate?profileId=${ids.profile}`);
  expect(body.conflicting).toBe(conflict ? true : undefined);
  expect(body.points).toMatchObject([{ value: 72, status: "optimal" }]);
});

test.each([
  { displayed: "study", day: "2025-01-11", status: "risk", conflict: true },
  { displayed: "study", day: "2025-01-12", status: "risk", conflict: false },
  { displayed: "study", day: "2025-01-11", status: "optimal", conflict: false },
  { displayed: "lab", day: "2025-01-11", status: "risk", conflict: true },
  { displayed: "other study", day: "2025-01-11", status: "risk", conflict: true },
] as const)(
  "a $displayed point with another $status study on $day has conflict $conflict",
  async ({ displayed, day, status, conflict }) => {
    const marker = { markerKey: "heart_rate", reportId: ids.first, unit: "bpm" };
    const study = { ...marker, source: "study" as const, performedAt: "2025-01-11" };
    const optimal = { ...study, value: 72, status: "optimal" as const };
    if (displayed === "lab") {
      store.rows.push({ ...marker, source: "lab", value: 80, status: "optimal" });
    }
    if (displayed === "other study") {
      store.rows.push({ ...optimal, performedAt: "2025-01-12", value: 80 });
    }
    const value = status === "risk" ? 150 : 75;
    store.rows.push(optimal, { ...study, performedAt: day, value, status });
    const response = await json(`/trends/heart_rate?profileId=${ids.profile}`);
    expect(response.status).toBe(200);
    const [point] = response.body.points as { conflict?: unknown }[];
    expect(point).toMatchObject({
      reportId: ids.first,
      collectedAt: "2025-01-10",
      value: displayed === "study" ? 72 : 80,
      status: "optimal",
    });
    const reading = { reportId: ids.first, unit: "bpm", labName: "Lab" };
    const normal = { ...reading, value: 72, status: "optimal" };
    const risk = { ...reading, value: 150, status: "risk" };
    const ownConflict = displayed === "study";
    expect(point?.conflict).toEqual(
      conflict
        ? {
            unit: "bpm",
            ...(ownConflict && { primary: risk }),
            readings: ownConflict ? [normal] : [normal, risk],
          }
        : undefined,
    );
  },
);

function permutations<T>([first, ...rest]: T[]): T[][] {
  if (first === undefined) return [[]];
  return permutations(rest).flatMap((order) =>
    Array.from({ length: order.length + 1 }, (_, index) => order.toSpliced(index, 0, first)),
  );
}

const conflictUploads = ["one report", "study later", "report later"];

test.each(conflictUploads)("Trends keeps both conflicts with %s", async (upload) => {
  const date = "2025-01-10";
  const split = upload !== "one report";
  const reportId = split ? ids.third : ids.first;
  const displayed = upload === "study later" ? ids.third : ids.first;
  if (split) {
    store.reports.push({
      ...store.reports[0]!,
      id: reportId,
      createdAt: new Date(`${date}T12:00:00Z`),
    });
    if (displayed === ids.first) store.reports[0]!.createdAt = new Date(`${date}T18:00:00Z`);
  }
  const marker = { markerKey: "heart_rate", unit: "bpm", source: "study" as const };
  const study = { ...marker, reportId, performedAt: "2025-01-11" };
  const day = { ...marker, reportId: ids.first, performedAt: date };
  const normal = { ...study, value: 72, status: "optimal" as const };
  const risk = { ...study, value: 150, status: "risk" as const };
  const watch = { ...day, value: 105, status: "watch" as const };
  const readings = [{ ...day, value: 65, status: "optimal" as const }, watch, normal, risk];
  const orders = split ? [readings, readings.toReversed()] : permutations(readings);
  const start = store.rows.length;
  const url = `/trends/heart_rate?profileId=${ids.profile}`;
  type Reading = { value: number };
  for (const order of orders) {
    store.rows.splice(start, 4, ...order);
    const kept = order.find(({ reportId }) => reportId === displayed)!;
    const preferred = kept.performedAt === date ? watch : risk;
    const { status, body } = await json(url);
    expect(status).toBe(200);
    expect(body.points).toMatchObject([
      { reportId: displayed, value: kept.value, status: kept.status },
    ]);
    const [point] = body.points as { conflict?: { primary?: Reading; readings: Reading[] } }[];
    expect(point?.conflict?.primary?.value).toBe(kept === preferred ? undefined : preferred.value);
    const alternatives = point?.conflict?.readings.map(({ value }) => value).sort((a, b) => a - b);
    expect(alternatives).toEqual([65, 72, 105, 150].filter((value) => value !== preferred.value));
  }
  if (split) {
    store.rows.splice(start, 4, normal, { ...risk, reportId: ids.first });
    const { body } = await json(url);
    expect(body.conflicting).toBeUndefined();
  }
});

test("a primary without a status does not make a conflict", async () => {
  store.reports.push({
    id: ids.third,
    profileId: ids.profile,
    collectedAt: "2025-07-10",
    createdAt: new Date("2025-07-10T12:00:00Z"),
  });
  const marker = { markerKey: "heart_rate", unit: "bpm" };
  store.rows.push(
    { ...marker, reportId: ids.second, value: 105, status: "watch" },
    { ...marker, reportId: ids.third, value: 72, status: null },
  );
  const { body } = await json(`/trends/heart_rate?profileId=${ids.profile}`);
  expect(body.conflicting).toBeUndefined();
  expect(body.points).toMatchObject([{ value: 72, status: "unknown" }]);
});

test("an unassessed primary keeps the evidence from two assessed readings", async () => {
  store.reports.push({
    id: ids.third,
    profileId: ids.profile,
    collectedAt: "2025-07-10",
    createdAt: new Date("2025-07-10T12:00:00Z"),
  });
  const marker = { markerKey: "heart_rate", unit: "bpm" };
  store.rows.push(
    { ...marker, reportId: ids.second, value: 105, status: "watch" },
    { ...marker, reportId: ids.second, value: 150, status: "risk" },
    { ...marker, reportId: ids.third, value: 72, status: null },
  );
  const { body } = await json(`/trends/heart_rate?profileId=${ids.profile}`);
  expect(body).toMatchObject({
    conflicting: true,
    points: [
      {
        reportId: ids.third,
        value: 72,
        status: "unknown",
        conflict: {
          readings: [
            { reportId: ids.second, value: 105, status: "watch" },
            { reportId: ids.second, value: 150, status: "risk" },
          ],
        },
      },
    ],
  });
});

test("a disputed first-day fasting glucose suppresses the base improvement", async () => {
  const glucose = {
    markerKey: "glucose_fasting",
    unit: "mg/dL",
    calibratedLow: 70,
    calibratedHigh: 99,
  };
  store.rows.push(
    { ...glucose, reportId: ids.first, value: 160, status: "risk" },
    { ...glucose, reportId: ids.first, value: 90, status: "optimal" },
    { ...glucose, reportId: ids.second, value: 102, status: "watch" },
  );
  const { body } = await json(`/trends/glucose_fasting?profileId=${ids.profile}`);
  expect(body).toMatchObject({
    direction: "improving",
    conflictDirection: null,
    points: [{ value: 160, conflict: { readings: [{ value: 90 }] } }, { value: 102 }],
  });
  expect(body.conflicting).toBeUndefined();
  expect(body.suggestion).toContain("moves toward your optimal range");
  expect(body.conflictSuggestion).toContain("The earlier readings do not agree.");
});

test("90 optimal before 160 risk keeps 90 in Trends and flags the watch comparison", async () => {
  const marker = {
    markerKey: "glucose_fasting",
    unit: "mg/dL",
    calibratedLow: 70,
    calibratedHigh: 99,
  };
  store.rows.splice(0, store.rows.length);
  store.rows.push(
    { ...marker, reportId: ids.first, value: 90, status: "optimal" },
    { ...marker, reportId: ids.first, value: 160, status: "risk" },
    { ...marker, reportId: ids.second, value: 102, status: "watch" },
  );

  const detail = (await json(`/trends/glucose_fasting?profileId=${ids.profile}`)).body;
  expect(detail).toMatchObject({
    direction: "worsening",
    conflictDirection: null,
    points: [
      {
        value: 90,
        status: "optimal",
        conflict: { readings: [{ value: 160, status: "risk", labName: "Lab" }] },
      },
      { value: 102, status: "watch" },
    ],
  });
  const list = (await json(`/trends?profileId=${ids.profile}`)).body;
  expect(list.markers).toEqual([detail]);
  expect(list.attention).toMatchObject([
    { markerKey: "glucose_fasting", value: 102, status: "watch", previous: { value: 160 } },
  ]);
  expect(list.attentionConflictKeys).toEqual(["glucose_fasting"]);
});

test("a vitamin D disagreement keeps the supplement precaution", async () => {
  const marker = {
    markerKey: "vitamin_d",
    unit: "ng/mL",
    calibratedLow: 30,
    calibratedHigh: 100,
  };
  store.reports.push({
    id: ids.third,
    profileId: ids.profile,
    collectedAt: "2025-07-10",
    createdAt: new Date("2025-07-10T12:00:00Z"),
  });
  store.rows.push(
    { ...marker, reportId: ids.first, value: 8, status: "risk" },
    { ...marker, reportId: ids.second, value: 40, status: "optimal" },
    { ...marker, reportId: ids.third, value: 25, status: "watch" },
  );
  const { body } = await json(`/trends/vitamin_d?profileId=${ids.profile}`);
  expect(body).toMatchObject({
    direction: "improving",
    conflicting: true,
    suggestion: expect.stringContaining("Ask if a supplement"),
    points: [{ value: 8 }, { value: 25, conflict: { readings: [{ value: 40 }] } }],
  });
  expect(body.conflictSuggestion).toContain("Ask your doctor which reading to use");
  expect(body.conflictSuggestion).toContain("Do not start a supplement on your own.");
  expect(body.conflictSuggestion).not.toContain("Ask if a supplement");
});

test("conflict fields leave the legacy detail, Compare and earlier values intact", async () => {
  const latest = { reportId: ids.second, markerKey: "heart_rate", unit: "bpm" };
  store.rows.push(
    { ...latest, reportId: ids.first, value: 150, status: "risk" },
    { ...latest, value: 72, status: "optimal" },
  );
  const detailUrl = `/trends/heart_rate?profileId=${ids.profile}`;
  const compareUrl = `/compare?a=${ids.first}&b=${ids.second}`;
  const earlierUrl = `/compare/earlier?reportId=${ids.second}`;
  const before = await Promise.all([json(detailUrl), json(compareUrl), json(earlierUrl)]);
  store.rows.push({ ...latest, value: 105, status: "watch" });
  const after = await Promise.all([json(detailUrl), json(compareUrl), json(earlierUrl)]);

  const legacy = (body: Record<string, unknown>) => ({
    ...body,
    conflictSuggestion: undefined,
    conflicting: undefined,
    points: (body.points as Record<string, unknown>[]).map((point) => ({
      ...point,
      conflict: undefined,
    })),
  });
  expect(legacy(after[0]!.body)).toEqual(legacy(before[0]!.body));
  expect(after.slice(1)).toEqual(before.slice(1));
  expect(after[0]!.body.conflictSuggestion).toContain("Ask your doctor which reading to use");
  expect(JSON.stringify(after[0]!.body)).not.toContain('"source"');
  expect(JSON.stringify(after[0]!.body)).not.toContain("performedAt");
});

const heartRateReadings = {
  optimal: 72,
  watch: 105,
  risk: 150,
};
const statusOrders = [
  ["risk", "optimal"],
  ["optimal", "risk"],
  ["risk", "watch"],
  ["watch", "risk"],
  ["watch", "optimal"],
  ["optimal", "watch"],
] as const;
const disagreementCases = (["first", "last"] as const).flatMap((day) =>
  (["one report", "two reports", "study"] as const).flatMap((source) =>
    statusOrders.map(([primary, alternative]) => ({ day, source, primary, alternative })),
  ),
);

test.each(disagreementCases)(
  "$day day in $source with $primary then $alternative keeps its legacy result and shows conflict",
  async ({ day, source, primary, alternative }) => {
    const onFirst = day === "first";
    const marker = {
      markerKey: "heart_rate",
      unit: "bpm",
      calibratedLow: source === "study" ? null : 60,
      calibratedHigh: source === "study" ? null : 100,
      source: source === "study" ? ("study" as const) : ("lab" as const),
    };
    const dayReport = store.reports[onFirst ? 0 : 1]!;
    const primaryReportId = source === "two reports" ? ids.third : dayReport.id;
    if (source === "two reports") {
      store.reports.push({
        ...dayReport,
        id: primaryReportId,
        createdAt: new Date(`${dayReport.collectedAt}T12:00:00Z`),
      });
    }
    const other = {
      ...marker,
      reportId: onFirst ? ids.second : ids.first,
      value: heartRateReadings.watch,
      status: "watch" as const,
    };
    const kept = { ...marker, reportId: primaryReportId, value: heartRateReadings[primary] };
    const added = { ...marker, reportId: dayReport.id, value: heartRateReadings[alternative] };
    store.rows.push(other, { ...kept, status: primary }, { ...added, status: primary });

    const url = `/trends/heart_rate?profileId=${ids.profile}`;
    const before = (await json(url)).body;
    const basePoints = before.points as { sameDay: { status: string }[] }[];
    const index = onFirst ? 0 : 1;
    if (source === "two reports") basePoints[index]!.sameDay[0]!.status = alternative;
    store.rows[store.rows.length - 1] = { ...added, status: alternative };
    const { body } = await json(url);
    const after = { ...body };
    const points = body.points as Record<string, unknown>[];
    const point = points[index]!;
    const evidence = point.conflict as {
      primary?: { value: number; status: string; reportId: string };
      readings: { value: number; status: string; reportId: string }[];
    };
    expect(point).toMatchObject({ status: primary, value: kept.value, reportId: primaryReportId });
    expect(evidence).toBeDefined();
    expect([evidence.primary ?? point, ...evidence.readings]).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ reportId: primaryReportId, value: kept.value, status: primary }),
        expect.objectContaining({
          reportId: dayReport.id,
          value: added.value,
          status: alternative,
        }),
      ]),
    );
    expect(onFirst ? body.conflictDirection : body.conflicting).toBe(onFirst ? null : true);
    expect(body.conflictSuggestion).toContain("do not agree.");
    expect(body.conflictSuggestion).not.toMatch(/Keep your current habits|moves toward/);
    expect(body.conflictSuggestion).toContain("Ask your doctor before you act on this.");
    if (before.direction === "worsening" || (!onFirst && primary === "risk")) {
      expect(body.conflictSuggestion).toContain(before.suggestion);
    }

    delete after.conflicting;
    delete after.conflictDirection;
    delete after.conflictSuggestion;
    after.points = points.map((reading) => {
      const legacy = { ...reading };
      delete legacy.conflict;
      return legacy;
    });
    expect(after).toEqual(before);
  },
);

test("a selected study supplies its own lab and the following lab change", async () => {
  const marker = { markerKey: "heart_rate", unit: "bpm", source: "study" as const };
  const earlier = { ...marker, reportId: ids.first };
  const risk = { ...earlier, value: 150, status: "risk" as const, labName: "Study Lab B" };
  store.rows.push(
    { ...earlier, value: 72, status: "optimal", labName: "Study Lab A" },
    risk,
    { ...risk },
    { ...marker, reportId: ids.second, value: 72, status: "optimal", labName: "Study Lab A" },
  );
  const { body } = await json(`/trends/heart_rate?profileId=${ids.profile}`);
  expect(body).toMatchObject({
    labCount: 1,
    displayLabCount: 2,
    points: [
      {
        labName: "Study Lab A",
        labChange: false,
        value: 72,
        displayLab: { name: "Study Lab B", change: false },
        conflict: {
          primary: { value: 150, status: "risk", labName: "Study Lab B" },
          readings: [{ value: 72, status: "optimal", labName: "Study Lab A" }],
        },
      },
      {
        labName: "Study Lab A",
        labChange: false,
        displayLab: { name: "Study Lab A", change: true },
      },
    ],
  });
});
