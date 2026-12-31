import { daysBetween } from "@mediwise/engine";
import { eq } from "drizzle-orm";
import { randomUUID } from "node:crypto";
import { beforeAll, expect, test } from "vitest";
import { db } from "../../db/client.js";
import { denseHistoryReports, insertDenseHistory } from "../../db/dense-history.js";
import {
  reportFiles,
  reportMarkers,
  reports,
  studies,
  studyMeasurements,
} from "../../db/schema.js";
import {
  compareReports,
  getTrend,
  listEarlierValues,
  listSeries,
  listTrends,
  verdictChange,
} from "./trends.service.js";

const lastDate = "2026-10-13";
const dense = denseHistoryReports(lastDate);
const moonLabs = dense.findIndex((report) => report.labName === "Moon Labs");
const sameDayTwin = moonLabs + 1;
const userId = randomUUID();
let profileId: string;
let ids: string[];

beforeAll(async () => {
  ({ profileId, reportIds: ids } = await insertDenseHistory(userId, dense));
});

async function glucose(owner = userId, profile = profileId) {
  return getTrend(owner, profile, "glucose_fasting");
}

async function hemoglobinSeries(
  ...points: [number, string, "optimal" | "watch" | "risk" | null][]
) {
  const owner = randomUUID();
  const dates = ["2026-01-05", "2026-01-20", "2026-02-05"];
  const history = points.map(([value, unit, status], index) => ({
    ...dense[index]!,
    collectedAt: dates[index]!,
    markers: [
      {
        markerKey: "hemoglobin",
        rawName: "Hemoglobin",
        value,
        valueText: null,
        unit,
        labRangeLow: 13,
        labRangeHigh: 17,
        calibratedLow: status ? 13 : null,
        calibratedHigh: status ? 17 : null,
        status,
        derived: false,
      },
    ],
  }));
  const seeded = await insertDenseHistory(owner, history);
  const { series } = await listSeries(owner, seeded.profileId);
  return series[0]!;
}

test("the year review keeps the first hemoglobin result when later reports use gm%", async () => {
  const series = await hemoglobinSeries(
    [14, "g/dL", "optimal"],
    [10, "gm%", "risk"],
    [12, "gm%", "watch"],
  );
  expect(series.unit).toBe("gm%");
  expect(series.points.map(({ value }) => value)).toEqual([14, 10, 12]);
  expect(verdictChange(series.points[0]!.status, series.latestStatus)).toBe("worsened");
});

test("the blood trend excludes an unassessed pleural fluid result in gm%", async () => {
  const series = await hemoglobinSeries(
    [1, "gm%", null],
    [14, "g/dL", "optimal"],
    [12, "g/dL", "watch"],
  );
  expect(series.points.map(({ value }) => value)).toEqual([14, 12]);
  expect(series.direction).toBe("worsening");
});

test("getTrend asks if worsening continues only for a visible change", async () => {
  async function trend(latest: number) {
    const owner = randomUUID();
    const visits = dense.slice(0, 2).map((report, index) => ({
      ...report,
      markers: [
        {
          markerKey: "creatinine",
          rawName: "Creatinine",
          value: index === 0 ? 2.344 : latest,
          valueText: null,
          unit: "mg/dL",
          labRangeLow: null,
          labRangeHigh: null,
          calibratedLow: 0.6,
          calibratedHigh: 1.2,
          status: "watch" as const,
          derived: false,
        },
      ],
    }));
    const seeded = await insertDenseHistory(owner, visits);
    return getTrend(owner, seeded.profileId, "creatinine");
  }

  const hidden = await trend(2.346);
  expect(hidden.direction).toBe("stable");
  expect(hidden.suggestion).toContain("Retest");
  expect(hidden.suggestion).not.toContain("continues");

  const visible = await trend(2.356);
  expect(visible.direction).toBe("worsening");
  expect(visible.suggestion).toContain("continues");
});

async function earlierByKey(reportId: string) {
  return new Map((await listEarlierValues(userId, reportId)).map((item) => [item.markerKey, item]));
}

test("Compare flags an unread page in either selected report only", async () => {
  const owner = randomUUID();
  const { reportIds } = await insertDenseHistory(owner, dense.slice(0, 3));
  const middle = reportIds[1]!;
  await db
    .update(reports)
    .set({ verdict: "We could not check 1 page." })
    .where(eq(reports.id, middle));
  const compare = (a: number, b: number) =>
    compareReports(owner, { a: reportIds[a]!, b: reportIds[b]! });
  expect(await compare(0, 2)).not.toMatchObject({ unchecked: true });
  expect.soft(await compare(0, 1)).toMatchObject({ unchecked: true });
  expect(await compare(1, 2)).toMatchObject({ unchecked: true });
});

test("audit row 11: two reports of one date give one glucose point, and the other value rides along", async () => {
  const { points, change } = await glucose();

  expect(points).toHaveLength(11);
  expect(points.find(({ collectedAt }) => collectedAt === "2026-09-15")).toMatchObject({
    reportId: ids[sameDayTwin],
    value: 98,
    sameDay: [{ reportId: ids[moonLabs], value: 95, labName: "Moon Labs" }],
  });
  expect(change).toEqual({ absolute: -3, percent: -3.2 });
});

test("the bucket-by-day rule picks the latest upload of a day, not the first row of the date", async () => {
  const owner = randomUUID();
  const seeded = await insertDenseHistory(owner, dense);
  await db
    .update(reports)
    .set({ createdAt: new Date(`${dense[moonLabs]!.collectedAt}T23:00:00Z`) })
    .where(eq(reports.id, seeded.reportIds[moonLabs]!));

  const { points } = await glucose(owner, seeded.profileId);

  expect(points.find(({ collectedAt }) => collectedAt === "2026-09-15")).toMatchObject({
    reportId: seeded.reportIds[moonLabs],
    value: 95,
    sameDay: [{ reportId: seeded.reportIds[sameDayTwin], value: 98 }],
  });
});

test("audit row 15: the 90-day zoom holds the weekly points and leaves out a panel from a year before", async () => {
  const owner = randomUUID();
  const yearBefore = denseHistoryReports("2025-10-13")[0]!;
  const seeded = await insertDenseHistory(owner, [yearBefore, ...dense]);

  const { points } = await glucose(owner, seeded.profileId);
  const days = points.map(({ collectedAt }) => collectedAt!);
  const recent = days.filter((day) => daysBetween(day, lastDate) <= 90);

  expect(days[0]).toBe("2025-08-04");
  expect(recent).toHaveLength(11);
  expect(recent[0]).toBe("2026-08-04");
  expect(recent.at(-1)).toBe(lastDate);
});

test("the newest earlier value with no same-day pair is each marker's own last value", async () => {
  const earlier = await earlierByKey(ids[4]!);

  expect(earlier.get("glucose_fasting")).toMatchObject({ value: 99, collectedAt: "2026-08-25" });
  expect(earlier.get("hba1c")).toMatchObject({ value: 6.1, collectedAt: "2026-08-04" });
});

test("the newest earlier value skips the same-day twin, and a later report takes the newest upload of that day", async () => {
  const twin = await earlierByKey(ids[sameDayTwin]!);
  const weekAfter = await earlierByKey(ids[sameDayTwin + 1]!);

  expect(twin.get("glucose_fasting")).toMatchObject({ value: 96, collectedAt: "2026-09-08" });
  expect(weekAfter.get("glucose_fasting")).toMatchObject({
    value: 98,
    reportId: ids[sameDayTwin],
    collectedAt: "2026-09-15",
  });
});

test("audit row 22: the second full panel takes each marker's newest earlier value, even six reports back", async () => {
  const earlier = await earlierByKey(ids[moonLabs]!);

  expect(earlier.get("glucose_fasting")).toMatchObject({ collectedAt: "2026-09-08" });
  expect(earlier.get("hba1c")).toMatchObject({ collectedAt: "2026-09-01" });
  expect(earlier.get("ldl_cholesterol")).toMatchObject({
    reportId: ids[0],
    collectedAt: "2026-08-04",
    labName: "Sunrise Diagnostics",
  });
});

test("audit row 17: compare with b alone skips the report of the same date as b", async () => {
  const { a, b } = await compareReports(userId, { b: ids[sameDayTwin]! });

  expect(a?.id).toBe(ids[moonLabs - 1]);
  expect(b?.id).toBe(ids[sameDayTwin]);
});

test("audit row 18: compare puts the older report first when the pair is picked newest first", async () => {
  const { a, b } = await compareReports(userId, { a: ids.at(-1)!, b: ids[0]! });

  expect([a?.id, b?.id]).toEqual([ids[0], ids.at(-1)]);
});

test("audit row 19: compare picks any two reports, also two narrow ones or a same-day pair", async () => {
  const glucoseRow = async (a: string, b: string) => {
    const { groups } = await compareReports(userId, { a, b });
    return groups.flatMap(({ rows }) => rows).find((row) => row.markerKey === "glucose_fasting");
  };

  expect(await glucoseRow(ids[1]!, ids.at(-2)!)).toMatchObject({ valueA: 104, valueB: 94 });
  expect(await glucoseRow(ids[sameDayTwin]!, ids[moonLabs]!)).toMatchObject({
    valueA: 95,
    valueB: 98,
  });
});

test("the MEDI-71 repeat rule links only rechecks of a watch glucose value in a weekly history", async () => {
  const { points } = await glucose();

  expect(points.map(({ status, linked }) => `${status}:${linked}`)).toEqual([
    "watch:true",
    "watch:true",
    "watch:true",
    "optimal:true",
    ...Array<string>(7).fill("optimal:false"),
  ]);
});

test("the MEDI-71 repeat rule links a weekly recheck of a risk value", async () => {
  const owner = randomUUID();
  const seeded = denseHistoryReports(lastDate);
  seeded.at(-2)!.markers.find(({ markerKey }) => markerKey === "glucose_fasting")!.status = "risk";
  const { profileId: profile } = await insertDenseHistory(owner, seeded);

  const { points } = await glucose(owner, profile);

  expect(points.slice(-3).map(({ status, linked }) => `${status}:${linked}`)).toEqual([
    "optimal:false",
    "risk:true",
    "optimal:true",
  ]);
});

test("the MEDI-71 repeat rule links an optimal recheck when the profile has only two report dates", async () => {
  const owner = randomUUID();
  const { profileId: profile } = await insertDenseHistory(owner, dense.slice(3, 5));

  const { points } = await glucose(owner, profile);

  expect(points.map(({ status, linked }) => `${status}:${linked}`)).toEqual([
    "optimal:true",
    "optimal:true",
  ]);
});

test.each([
  { primary: 72, lab: false, performedAt: null },
  { primary: 150, lab: false, performedAt: null },
  { primary: 72, lab: true, performedAt: null },
  { primary: 72, lab: true, performedAt: "2026-01-20" },
  { primary: 72, lab: true, performedAt: "2026-01-21" },
])("heart rate keeps legacy primary $primary with lab $lab on $performedAt", async (row) => {
  const { primary, lab, performedAt } = row;
  const owner = randomUUID();
  const history = Array.from({ length: 20 }, (_, index) => ({
    ...dense[0]!,
    collectedAt: `2026-01-${String(index + 1).padStart(2, "0")}`,
  }));
  const seeded = await insertDenseHistory(owner, history);
  const files = seeded.reportIds.map((reportId) => ({
    id: randomUUID(),
    reportId,
    storagePath: `${owner}/${reportId}.pdf`,
    mime: "application/pdf",
    size: 1000,
  }));
  await db.insert(reportFiles).values(files);
  if (lab) {
    await db.insert(reportMarkers).values(
      seeded.reportIds.map((reportId) => ({
        reportId,
        markerKey: "heart_rate",
        rawName: "Heart rate",
        value: 72,
        unit: "bpm",
        status: "optimal" as const,
        calibratedLow: 60,
        calibratedHigh: 100,
      })),
    );
  }
  const scans = files.flatMap(({ id, reportId }) =>
    (lab ? [0] : [0, 1]).map((pageIndex) => ({
      id: randomUUID(),
      reportId,
      reportFileId: id,
      kind: "ecg" as const,
      performedAt,
      pageIndex,
    })),
  );
  await db.insert(studies).values(scans);
  await db.insert(studyMeasurements).values(
    scans.map(({ id, pageIndex }) => {
      const risk = lab || (pageIndex === 0) === (primary === 150);
      return {
        studyId: id,
        key: "heart_rate",
        value: risk ? 150 : 72,
        status: risk ? ("risk" as const) : ("optimal" as const),
        unit: "bpm",
      };
    }),
  );

  const trend = await getTrend(owner, seeded.profileId, "heart_rate");
  expect(trend.points.map(({ value }) => value)).toEqual(history.map(() => primary));
  expect(trend.points.map(({ status }) => status)).toEqual(
    history.map(() => (primary === 150 ? "risk" : "optimal")),
  );
  const point = trend.points.at(-1);
  if (!lab) {
    expect(point?.conflict).toMatchObject({
      ...(primary === 72 && { primary: { value: 150, status: "risk" } }),
      readings: [{ reportId: seeded.reportIds.at(-1), unit: "bpm", value: 72, status: "optimal" }],
    });
  } else if (performedAt === null || performedAt === history.at(-1)?.collectedAt) {
    expect(point?.conflict?.readings).toEqual([
      { reportId: seeded.reportIds.at(-1), unit: "bpm", value: 150, status: "risk", labName: null },
    ]);
  } else {
    expect(point?.conflict).toBeUndefined();
  }
});

test.each([false, true])("an out of range study survives the stored order %s", async (reverse) => {
  const owner = randomUUID();
  const { profileId, reportIds } = await insertDenseHistory(owner, dense.slice(0, 2));
  const [first, second] = reportIds;
  const files = [first!, second!].map((reportId) => ({
    id: randomUUID(),
    reportId,
    pageIndex: 0,
    storagePath: `${owner}/${reportId}.pdf`,
    mime: "application/pdf",
    size: 1000,
  }));
  await db.insert(reportFiles).values(files);
  const scans = [files[0]!, files[1]!, files[1]!].map(({ id, reportId }, pageIndex) => ({
    id: randomUUID(),
    reportId,
    reportFileId: id,
    pageIndex,
    kind: "ultrasound" as const,
  }));
  await db.insert(studies).values(scans);
  const optimal = { value: 14, status: "optimal" as const };
  const outside = { value: 15.5, status: null };
  const repeats = reverse ? [optimal, outside] : [outside, optimal];
  await db.insert(studyMeasurements).values(
    [{ ...optimal, value: 15 }, ...repeats].map((reading, index) => ({
      ...reading,
      studyId: scans[index]!.id,
      key: "liver_length",
      unit: "cm",
      printedRange: "less than 15 cm",
    })),
  );

  const detail = await getTrend(owner, profileId, "liver_length");
  expect(detail).toMatchObject({
    points: [
      { value: 15, status: "optimal" },
      { value: 15.5, status: "unknown" },
    ],
    direction: "worsening",
  });
  const compare = await compareReports(owner, { a: first!, b: second! });
  const row = compare.groups
    .flatMap(({ rows }) => rows)
    .find(({ markerKey }) => markerKey === "liver_length");
  expect(row).toMatchObject({
    valueA: 15,
    valueB: 15.5,
    statusB: "unknown",
    verdictChange: "worsened",
  });
});

test.each([false, true])("ECG conflict keeps both labs, risk first: %s", async (riskFirst) => {
  const owner = randomUUID();
  const { profileId, reportIds } = await insertDenseHistory(owner, dense.slice(0, 2));
  const optimal = {
    reportId: reportIds[0]!,
    labName: "Lab A",
    value: 72,
    status: "optimal" as const,
  };
  const risk = { reportId: reportIds[0]!, labName: "Lab B", value: 150, status: "risk" as const };
  const later = { reportId: reportIds[1]!, labName: "Lab B", value: 105, status: "watch" as const };
  const ordered = riskFirst ? [risk, optimal, later] : [optimal, risk, later];
  const files = ordered.map(({ reportId, labName }, pageIndex) => ({
    id: randomUUID(),
    reportId,
    labName,
    pageIndex,
    storagePath: `${owner}/${reportId}/${pageIndex}.pdf`,
    mime: "application/pdf",
    size: 1000,
  }));
  const scans = files.map(({ id, reportId, pageIndex }) => ({
    id: randomUUID(),
    reportId,
    reportFileId: id,
    kind: "ecg" as const,
    pageIndex,
  }));
  await db.insert(reportFiles).values(files);
  await db.insert(studies).values(scans);
  await db.insert(studyMeasurements).values(
    ordered.map(({ value, status }, index) => ({
      studyId: scans[index]!.id,
      key: "heart_rate",
      unit: "bpm",
      value,
      status,
    })),
  );

  const detail = await getTrend(owner, profileId, "heart_rate");
  expect(detail).toMatchObject({
    labCount: riskFirst ? 1 : 2,
    mixedLabEvidence: true,
    points: [
      {
        ...(riskFirst ? risk : optimal),
        labChange: false,
        calibratedRange: null,
        conflict: { readings: [{ ...optimal, unit: "bpm" }] },
      },
      { ...later, labChange: !riskFirst, calibratedRange: null },
    ],
  });
  const [first, second] = detail.points;
  expect(first?.conflict?.primary).toEqual(riskFirst ? undefined : { ...risk, unit: "bpm" });
  expect(detail.displayLabCount).toBe(riskFirst ? undefined : 1);
  expect(first?.displayLab).toEqual(riskFirst ? undefined : { name: "Lab B", change: false });
  expect(second?.displayLab).toEqual(riskFirst ? undefined : { name: "Lab B", change: false });
  const list = await listTrends(owner, profileId);
  expect(list.markers.find(({ markerKey }) => markerKey === "heart_rate")).toEqual(detail);
  expect(list.attention.some(({ markerKey }) => markerKey === "heart_rate")).toBe(false);
});

test.each([false, true])("ECG conflict on another day, risk first: %s", async (riskFirst) => {
  const owner = randomUUID();
  const collectedAt = "2026-01-10";
  const history = [{ ...dense[0]!, collectedAt, createdAt: new Date(`${collectedAt}T10:00:00Z`) }];
  const { profileId, reportIds } = await insertDenseHistory(owner, history);
  const reportId = reportIds[0]!;
  const fileId = randomUUID();
  await db.insert(reportFiles).values({
    id: fileId,
    reportId,
    storagePath: `${owner}/${reportId}.pdf`,
    mime: "application/pdf",
    size: 1000,
  });
  const scans = [0, 1].map((pageIndex) => ({
    id: randomUUID(),
    reportId,
    reportFileId: fileId,
    kind: "ecg" as const,
    pageIndex,
    performedAt: "2026-01-11",
  }));
  await db.insert(studies).values(scans);
  const unit = "bpm";
  const optimal = { value: 72, status: "optimal" as const };
  const risk = { value: 150, status: "risk" as const };
  const ordered = riskFirst ? [risk, optimal] : [optimal, risk];
  await db.insert(studyMeasurements).values(
    ordered.map((reading, index) => ({
      ...reading,
      studyId: scans[index]!.id,
      key: "heart_rate",
      unit,
    })),
  );

  const detail = await getTrend(owner, profileId, "heart_rate");
  const [point] = detail.points;
  expect(point).toMatchObject({ reportId, collectedAt });
  expect(point?.conflict?.unit).toBe(unit);
  const readings = [point?.conflict?.primary ?? point, ...(point?.conflict?.readings ?? [])];
  expect(readings).toHaveLength(2);
  expect(readings).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ reportId, ...optimal, labName: null }),
      expect.objectContaining({ reportId, ...risk, labName: null }),
    ]),
  );
  expect(detail.conflicting).toBe(true);
  const list = await listTrends(owner, profileId);
  expect(list.conflictMarkers).toContainEqual(detail);
});

test("Trends returns watch evidence for the attention dates", async () => {
  const owner = randomUUID();
  const dates = ["2026-01-10", "2026-01-20", "2026-01-30"];
  const history = dates.map((collectedAt) => ({ ...dense[0]!, collectedAt, labName: "Lab B" }));
  const { profileId, reportIds } = await insertDenseHistory(owner, history);
  const [first, second, third] = reportIds;
  const markerKey = "heart_rate";
  const unit = "bpm";
  const marker = { markerKey, rawName: "Heart rate", unit, value: 150, status: "risk" } as const;
  await db.insert(reportMarkers).values({ ...marker, reportId: first! });
  const readings = [
    { reportId: second!, value: 72, unit, status: "optimal", labName: "Lab A" },
    { reportId: second!, value: 150, unit, status: "risk", labName: "Lab B" },
  ] as const;
  const files = readings.map(({ reportId, labName }, pageIndex) => ({
    id: randomUUID(),
    reportId,
    labName,
    pageIndex,
    storagePath: `${owner}/${reportId}/${pageIndex}.pdf`,
    mime: "application/pdf",
    size: 1000,
  }));
  const scans = files.map(({ id, reportId, pageIndex }) => ({
    id: randomUUID(),
    reportId,
    reportFileId: id,
    kind: "ecg" as const,
    pageIndex,
  }));
  await db.insert(reportFiles).values(files);
  await db.insert(studies).values(scans);
  await db.insert(studyMeasurements).values(
    readings.map(({ value, status }, index) => ({
      studyId: scans[index]!.id,
      key: markerKey,
      unit,
      value,
      status,
    })),
  );

  const unrelated = await listTrends(owner, profileId);
  expect(unrelated.attention).toContainEqual(
    expect.objectContaining({ markerKey, date: dates[0], value: 150, previous: null }),
  );
  expect(unrelated.latestConflictKeys).toContain(markerKey);
  expect(unrelated.attentionConflicts).toBeUndefined();

  await db.insert(reportMarkers).values({ ...marker, reportId: second! });
  const current = await listTrends(owner, profileId);
  expect(current.attention).toContainEqual(expect.objectContaining({ markerKey, date: dates[1] }));
  const evidence = {
    date: dates[1],
    readings: [readings[1], readings[0]],
  };
  expect(current.attentionConflicts).toEqual([{ markerKey, current: evidence }]);

  await db.insert(reportMarkers).values({ ...marker, reportId: third!, value: 170 });
  const previous = await listTrends(owner, profileId);
  expect(previous.attention).toContainEqual(
    expect.objectContaining({
      markerKey,
      date: dates[2],
      previous: { date: dates[1], value: 150, reportId: second },
    }),
  );
  expect(previous.attentionConflicts).toEqual([{ markerKey, previous: evidence }]);
});

test.each([false, true])(
  "stored text alternatives keep both labs, reversed %s",
  async (reverse) => {
    const owner = randomUUID();
    const { profileId, reportIds } = await insertDenseHistory(owner, dense.slice(0, 1));
    const reportId = reportIds[0]!;
    const negative = {
      reportId,
      valueText: "Negative",
      status: "optimal",
      labName: "Lab A",
    } as const;
    const positive = {
      reportId,
      valueText: "Positive",
      status: "risk",
      labName: "Lab B",
    } as const;
    const evidence = reverse ? [positive, negative] : [negative, positive];
    const files = evidence.map(({ labName }, pageIndex) => ({
      id: randomUUID(),
      reportId,
      labName,
      pageIndex,
      storagePath: `${owner}/${reportId}/${pageIndex}.pdf`,
      mime: "application/pdf",
      size: 1000,
    }));
    await db.insert(reportFiles).values(files);
    await db.insert(reportMarkers).values(
      evidence.map(({ valueText, status }, index) => ({
        reportId,
        reportFileId: files[index]!.id,
        markerKey: "hbsag",
        rawName: "HBsAg",
        valueText,
        status,
      })),
    );

    await expect(getTrend(owner, profileId, "hbsag")).rejects.toMatchObject({ status: 404 });
    const detail = await getTrend(owner, profileId, "hbsag", "en", true);
    expect(detail.points).toEqual([]);
    expect(detail.textConflicts).toEqual([
      { date: dense[0]!.collectedAt, readings: [], textReadings: evidence },
    ]);
    const list = await listTrends(owner, profileId);
    expect(list.textConflictMarkers).toEqual([detail]);
  },
);
