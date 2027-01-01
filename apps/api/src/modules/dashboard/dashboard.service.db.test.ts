import { daysBetween, isUncheckedPrintedReading } from "@mediwise/engine";
import { randomUUID } from "node:crypto";
import { expect, test } from "vitest";
import { db } from "../../db/client.js";
import { reportFiles, reports, studies, studyMeasurements } from "../../db/schema.js";
import { denseHistoryReports, insertDenseHistory } from "../../db/dense-history.js";
import { listMarkerHistory } from "./dashboard.repo.js";
import { getDashboard, getFamily } from "./dashboard.service.js";

const lastDate = "2026-10-13";
const dense = denseHistoryReports(lastDate);

/** Seeds the history up to the glucose-only report before the last, so the newest HbA1c is the watch value of 15 Sep. */
async function seedWithoutLastReport() {
  const userId = randomUUID();
  const { profileId } = await insertDenseHistory(userId, dense.slice(0, -1));
  return { userId, profileId, today: dense.at(-2)!.collectedAt };
}

test("audit row 4: Home compares the newest full panel with the previous full panel, not a glucose-only report", async () => {
  const userId = randomUUID();
  const { profileId, reportIds } = await insertDenseHistory(userId, dense);

  const { latest, newSince } = await getDashboard(userId, profileId);

  expect(latest).toMatchObject({
    id: reportIds[dense.findIndex((report) => report.labName === "Moon Labs")],
    deltaSincePrevious: { score: 5, since: "2026-08-04" },
  });
  expect(newSince.map(({ date }) => date)).toEqual(["2026-10-13", "2026-10-06", "2026-09-29"]);
});

test("audit row 7: a marker the latest report did not measure keeps the retest date of its last value", async () => {
  const { userId, profileId } = await seedWithoutLastReport();

  const { retests } = await getDashboard(userId, profileId);

  expect(retests).toEqual([
    { markerKey: "hba1c", name: "HbA1c", dueOn: "2027-09-14", measuredOn: "2026-09-15" },
  ]);
});

test("audit row 8: the retest rule sees the HbA1c of 15 Sep as measured in the last 30 days", async () => {
  const { userId, profileId, today } = await seedWithoutLastReport();

  const { retests } = await getDashboard(userId, profileId);

  expect(retests.map(({ measuredOn }) => daysBetween(measuredOn, today))).toEqual([21]);
});

test("audit row 9: the retest names the day the marker was measured, not the day of the latest report", async () => {
  const { userId, profileId, today } = await seedWithoutLastReport();

  const { recent, retests } = await getDashboard(userId, profileId);

  expect(recent[0]?.date).toBe(today);
  expect(retests[0]?.measuredOn).toBe("2026-09-15");
});

test("audit row 10: a profile with weekly reports has a typical gap of 7 days", async () => {
  const userId = randomUUID();
  await insertDenseHistory(userId, dense);

  const [profile] = await getFamily(userId);

  expect(profile).toMatchObject({ typicalGapDays: 7, latest: { date: lastDate } });
});

test.each([
  {
    collectedAt: null,
    reportedAt: "2026-05-30",
    familyDate: "2026-05-30",
    homeDate: "2026-06-01",
  },
  {
    collectedAt: "2026-06-02",
    reportedAt: "2026-05-30",
    familyDate: "2026-06-02",
    homeDate: "2026-06-02",
  },
  {
    collectedAt: null,
    reportedAt: null,
    familyDate: "2026-06-01",
    homeDate: "2026-06-01",
    uploaded: true,
  },
])("Family uses $familyDate and Home uses $homeDate", async (expected) => {
  const { collectedAt, reportedAt, familyDate, homeDate, uploaded } = expected;
  const userId = randomUUID();
  const createdAt = new Date("2026-06-01T23:30:00Z");
  const { profileId } = await insertDenseHistory(userId, []);
  const [report] = await db
    .insert(reports)
    .values({ profileId, status: "done", sourceKind: "pdf", collectedAt, reportedAt, createdAt })
    .returning({ id: reports.id });
  const id = report!.id;

  const [[member], home] = await Promise.all([getFamily(userId), getDashboard(userId, profileId)]);

  expect(member?.latest).toMatchObject({ id, date: familyDate });
  if (uploaded) {
    expect(member?.latest?.uploaded).toBe(true);
  } else {
    expect(member?.latest).not.toHaveProperty("uploaded");
  }
  expect(home.latest).toMatchObject({ id, date: homeDate, collectedAt });
  expect(home.recent[0]).toMatchObject({ id, date: homeDate, collectedAt });
});

test("Home attention reads every report: B12 at risk on the full panel stays, HbA1c optimal on the last report drops out", async () => {
  const userId = randomUUID();
  const { profileId, reportIds } = await insertDenseHistory(userId, dense);

  const { attention } = await getDashboard(userId, profileId);

  const keys = attention.map(({ markerKey }) => markerKey);
  expect(new Set(keys).size).toBe(keys.length);
  expect(keys).not.toContain("hba1c");
  expect(attention.find(({ markerKey }) => markerKey === "vitamin_b12")).toMatchObject({
    group: "risk",
    reportId: reportIds[dense.findIndex((report) => report.labName === "Moon Labs")],
    date: "2026-09-15",
  });
});

test("Home blocks retry only for the report with a dropped original", async () => {
  const { userId, profileId } = await seedWithoutLastReport();
  const dropped = randomUUID();
  const retryable = randomUUID();
  const report = { profileId, status: "failed", sourceKind: "pdf" } as const;
  await db.insert(reports).values([
    { ...report, id: dropped, collectedAt: "2026-12-02" },
    { ...report, id: retryable, collectedAt: "2026-12-01" },
  ]);
  const file = { mime: "application/pdf", size: 1, skipReason: "identity" } as const;
  await db.insert(reportFiles).values([
    { ...file, reportId: dropped, storagePath: `${userId}/${dropped}/0.pdf` },
    {
      ...file,
      reportId: retryable,
      storagePath: `${userId}/${retryable}/0.pdf`,
      pageClasses: ["identity_document"],
    },
  ]);
  const { recent } = await getDashboard(userId, profileId);
  expect(recent.slice(0, 2)).toMatchObject([
    { id: dropped, canRetry: false },
    { id: retryable, canRetry: true },
  ]);
});

test("marker history puts flagged rows first and skips unbounded null statuses", async () => {
  const userId = randomUUID();
  const base = { ...dense[0]!.markers[0]!, markerKey: "glucose_fasting", unit: "mg/dL" };
  const unknown = { ...base, status: null, calibratedLow: null, calibratedHigh: null };
  const markers = [
    { ...unknown, value: 90, calibratedLow: 70 },
    { ...unknown, value: 91, calibratedHigh: 99 },
    { ...unknown, value: 92 },
    { ...base, value: 130, status: "risk" as const },
  ];
  const { profileId } = await insertDenseHistory(userId, [{ ...dense[0]!, markers }]);
  const history = await listMarkerHistory(userId, profileId);
  expect(new Set(history.map(({ value }) => value))).toEqual(new Set([90, 91, 130]));
  expect(history.at(-1)?.status).toBe("risk");
  expect((await getDashboard(userId, profileId)).attention).toMatchObject([
    { markerKey: "glucose_fasting", group: "risk" },
  ]);
});

test("marker history includes unchecked hemoglobin only on request", async () => {
  const userId = randomUUID();
  const marker = {
    ...dense[0]!.markers[0]!,
    markerKey: "hemoglobin",
    rawName: "Hemoglobin",
    value: 14,
    valueText: null,
    unit: "gm%",
    labRangeLow: 13,
    labRangeHigh: 17,
    status: null,
    calibratedLow: null,
    calibratedHigh: null,
    derived: false,
  };
  const { profileId, reportIds } = await insertDenseHistory(userId, [
    { ...dense[0]!, markers: [marker] },
  ]);
  expect(await listMarkerHistory(userId, profileId)).toEqual([]);
  expect(await listMarkerHistory(userId, profileId, [], isUncheckedPrintedReading)).toMatchObject([
    {
      reportId: reportIds[0],
      markerKey: "hemoglobin",
      value: 14,
      unit: "gm%",
      status: null,
      calibratedLow: null,
      calibratedHigh: null,
    },
  ]);
});

test.each(["neutrophils_abs", "neutrophils_pct"])(
  "Home keeps the low count and worsening pattern after an unbounded held %s",
  async (markerKey) => {
    const userId = randomUUID();
    const base = {
      ...dense[0]!.markers[0]!,
      derived: false,
      valueText: null,
      labRangeLow: null,
      labRangeHigh: null,
      status: "risk" as const,
    };
    const low = {
      ...base,
      markerKey: "neutrophils_abs",
      value: 0.6,
      unit: "10^3/µL",
      calibratedLow: 2,
      calibratedHigh: 7,
    };
    const homocysteine = {
      ...base,
      markerKey: "homocysteine",
      value: 18,
      unit: "µmol/L",
      calibratedLow: 5,
      calibratedHigh: 10,
    };
    const b12 = {
      ...base,
      markerKey: "vitamin_b12",
      value: 300,
      unit: "pg/mL",
      status: "watch" as const,
      calibratedLow: 400,
      calibratedHigh: 900,
    };
    const normal = { ...low, value: 4, status: "optimal" as const };
    const held = {
      ...base,
      markerKey,
      value: 4000,
      unit: "/cu.mm",
      calibratedLow: null,
      calibratedHigh: null,
      status: null,
    };
    const { profileId, reportIds } = await insertDenseHistory(userId, [
      { ...dense[0]!, collectedAt: "2026-01-01", markers: [low, homocysteine, b12] },
      {
        ...dense[1]!,
        collectedAt: "2026-01-07",
        markers: [normal, { ...homocysteine, value: 22 }],
      },
      { ...dense[2]!, collectedAt: "2026-03-01", markers: [held] },
    ]);
    const history = await listMarkerHistory(userId, profileId);
    expect(history.at(-1)).toMatchObject({ reportId: reportIds[2], markerKey, status: null });
    const home = await getDashboard(userId, profileId);
    expect(home.attention.find((item) => item.markerKey === low.markerKey)).toMatchObject({
      reportId: reportIds[0],
      value: low.value,
      group: "risk",
      direction: "stable",
    });
    expect(home.patterns.find(({ key }) => key === "b12_deficiency")?.change).toBe("worsening");
  },
);

test("Home keeps stable glucose and new B12 patterns after a held-only report", async () => {
  const userId = randomUUID();
  const base = {
    ...dense[0]!.markers[0]!,
    derived: false,
    valueText: null,
    labRangeLow: null,
    labRangeHigh: null,
    calibratedLow: null,
    calibratedHigh: null,
  };
  const glucose = {
    ...base,
    markerKey: "glucose_fasting",
    value: 99.4,
    unit: "mg/dL",
    status: "watch" as const,
    calibratedLow: 70,
    calibratedHigh: 99,
  };
  const homocysteine = {
    ...base,
    markerKey: "homocysteine",
    value: 8,
    unit: "µmol/L",
    status: "optimal" as const,
    calibratedLow: 5,
    calibratedHigh: 10,
  };
  const b12 = {
    ...base,
    markerKey: "vitamin_b12",
    value: 300,
    unit: "pg/mL",
    status: "watch" as const,
    calibratedLow: 400,
    calibratedHigh: 900,
  };
  const held = { ...base, markerKey: "wbc_count", value: 8000, unit: "/cu.mm", status: null };
  const { profileId, reportIds } = await insertDenseHistory(userId, [
    { ...dense[0]!, collectedAt: "2026-01-01", markers: [glucose, homocysteine, b12] },
    {
      ...dense[1]!,
      collectedAt: "2026-01-02",
      markers: [
        { ...glucose, value: 99, status: "optimal" },
        { ...homocysteine, value: 18, status: "risk" },
      ],
    },
    { ...dense[2]!, collectedAt: "2026-01-03", markers: [held] },
  ]);
  const { patterns } = await getDashboard(userId, profileId);
  expect(patterns.find(({ key }) => key === "prediabetes")).toMatchObject({
    change: "stable",
    matched: [{ markerKey: "glucose_fasting", value: 99.4, reportId: reportIds[0] }],
  });
  expect(patterns.find(({ key }) => key === "b12_deficiency")?.change).toBe("new");
});

test.each([
  { performedAt: "2026-06-11", withLab: true, disputed: true, path: "sequence" },
  { performedAt: null, withLab: true, disputed: true, path: "sequence" },
  { performedAt: "2026-06-10", withLab: true, disputed: false, path: "sequence" },
  { performedAt: null, withLab: false, disputed: true, path: "history" },
  { performedAt: "2026-06-09", withLab: false, disputed: true, bothDated: true, path: "history" },
  { performedAt: "2026-06-09", withLab: false, disputed: true, bothDated: true, path: "sequence" },
])("ECG conflict on $performedAt via $path with lab $withLab", async (example) => {
  const { performedAt, withLab, disputed, bothDated, path } = example;
  const userId = randomUUID();
  const date = "2026-06-11";
  const pulse = {
    ...dense[0]!.markers[0]!,
    markerKey: "heart_rate",
    value: 72,
    unit: "bpm",
    status: "optimal",
    calibratedLow: 60,
    calibratedHigh: 100,
  } as const;
  const neutral = { ...pulse, markerKey: "glucose_fasting", value: 90, unit: "mg/dL" };
  const visit = (collectedAt: string, markers: (typeof dense)[number]["markers"]) => ({
    ...dense[0]!,
    collectedAt,
    markers,
  });
  const { profileId, reportIds } = await insertDenseHistory(userId, [
    visit("2026-06-10", [withLab ? { ...pulse, value: 150, status: "risk" } : neutral]),
    visit(date, [withLab ? pulse : neutral]),
    ...(path === "sequence" ? [] : [visit("2026-06-12", [neutral])]),
  ]);
  const reportId = reportIds[1]!;
  const reportFileId = randomUUID();
  const studyId = randomUUID();
  await db.insert(reportFiles).values({
    id: reportFileId,
    reportId,
    storagePath: `${userId}/${reportId}/ecg.pdf`,
    mime: "application/pdf",
    size: 1000,
  });
  const study = { reportId, reportFileId, kind: "ecg" as const };
  const marker = { key: "heart_rate", unit: "bpm" };
  await db.insert(studies).values({ ...study, id: studyId, pageIndex: 1, performedAt });
  if (!withLab) {
    const firstStudy = randomUUID();
    await db.insert(studies).values({
      ...study,
      id: firstStudy,
      pageIndex: 0,
      performedAt: bothDated ? performedAt : null,
    });
    await db
      .insert(studyMeasurements)
      .values({ ...marker, studyId: firstStudy, value: 72, status: "optimal" });
  }
  const before = await getDashboard(userId, profileId);
  expect(before.attention).toEqual([]);

  await db.insert(studyMeasurements).values({ ...marker, studyId, value: 150, status: "risk" });
  const { conflicts, ...legacy } = await getDashboard(userId, profileId);
  if (!withLab) {
    const newestFinding =
      path === "sequence"
        ? { reportId, title: "Heart rate on the ECG 150 bpm has risk status" }
        : before.newestFinding;
    expect(legacy).toEqual({ ...before, newestFinding });
  }
  for (const key of ["attention", "patterns", "suggestions"] as const) {
    expect(legacy[key]).toEqual(before[key]);
  }
  expect(conflicts).toEqual(
    disputed
      ? {
          markers: [{ markerKey: "heart_rate", name: "Heart rate on the ECG", date }],
          clearedPatterns: [],
        }
      : undefined,
  );
});
