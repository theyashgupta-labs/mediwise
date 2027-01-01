import { expect, test } from "vitest";
import type { ReportHeader, TrendDetail, TrendItem } from "../types";
import { activeFilterCount } from "../components/trend-controls";
import { reportLabels, summaryLine } from "./comparison";
import {
  displayDirection,
  formatChange,
  matchesTrend,
  roundsToNoChange,
  sortTrends,
  sparklinePoints,
} from "./trends";

const item = (name: string, percent: number | null) =>
  ({ name, change: { absolute: 1, percent }, points: [] as TrendItem["points"] }) as TrendItem;

test("a change prints its sign, unit and percent", () => {
  expect(formatChange({ absolute: -40, percent: -25 }, 0, "mg/dL")).toBe("−40 mg/dL (−25%)");
  expect(formatChange({ absolute: 0.3, percent: null }, 1, "ratio")).toBe("+0.3");
  expect(formatChange({ absolute: 6.2, percent: 15.1 }, 0, "mg/dL")).toBe("+6.2 mg/dL (+15.1%)");
  expect(formatChange({ absolute: 0, percent: 0 }, 0, "mg/dL")).toBe("No change");
});

test("the biggest change sorts first by percent, and a change without a percent sorts last", () => {
  const sorted = sortTrends([item("A", 5), item("B", null), item("C", -30)], "change");
  expect(sorted.map((row) => row.name)).toEqual(["C", "A", "B"]);
  expect(sortTrends([item("b", 1), item("a", 2)], "name").map((row) => row.name)).toEqual([
    "a",
    "b",
  ]);
});

test("a sparkline puts the highest value at the top and a flat series in the middle", () => {
  expect(sparklinePoints([1, 3], 20, 10)).toEqual([
    { x: 2, y: 8 },
    { x: 18, y: 2 },
  ]);
  expect(sparklinePoints([5, 5], 20, 10).map((point) => point.y)).toEqual([5, 5]);
});

test("a sparkline of a small change on a large value stays nearly flat", () => {
  const [first, last] = sparklinePoints([100, 104], 64, 24).map((point) => point.y);
  expect(Math.abs(first! - last!)).toBeLessThan(2);
  const [low, high] = sparklinePoints([0, 50], 64, 24).map((point) => point.y);
  expect(low! - high!).toBe(20);
});

test("a short change prints the percent, or the full change when there is no percent", () => {
  expect(formatChange({ absolute: -1, percent: -20 }, 0, "g/dL", false, true)).toBe("−20%");
  expect(formatChange({ absolute: 0.3, percent: null }, 1, "ratio", false, true)).toBe("+0.3");
  expect(formatChange({ absolute: 0, percent: 0 }, 0, "mg/dL", false, true)).toBe("No change");
});

test("the filter count leaves out the category when the category row is on screen", () => {
  const search = { category: "lipids", direction: "worsening", status: "risk" } as const;
  expect(activeFilterCount(search, true)).toBe(3);
  expect(activeFilterCount(search, false)).toBe(2);
  expect(activeFilterCount({ sort: "name" }, true)).toBe(0);
});

test("the summary names a marker that was not retested only when there is one", () => {
  const summary = { improved: 12, worsened: 4, same: 60, new: 3, gone: 0 };
  expect(summaryLine(summary)).toBe("12 improved, 4 worsened, 60 same, 3 new");
  expect(summaryLine({ ...summary, gone: 2 })).toBe(
    "12 improved, 4 worsened, 60 same, 3 new, 2 not retested",
  );
});

test("the compare picker uses file names, upload dates and numbers to distinguish reports", () => {
  const report = (id: string, collectedAt: string, title: string | null, fileName: string | null) =>
    ({ id, collectedAt, createdAt: `${collectedAt}T12:00:00Z`, title, fileName }) as ReportHeader;
  const labels = reportLabels([
    report("a", "2026-02-10", "10 Feb 2026 · blood panel (20 markers)", "blood.pdf"),
    report("b", "2026-02-10", "10 Feb 2026 · blood panel (20 markers)", "urine.pdf"),
    report("c", "2026-02-10", "10 Feb 2026 · ultrasound", "scan.pdf"),
    report("d", "2025-02-10", null, "old.pdf"),
    report("e", "2026-02-11", "Panel", "panel.pdf"),
    report("f", "2026-02-12", "Panel", "panel.pdf"),
    report("g", "2026-02-13", "Scan", null),
    report("h", "2026-02-13", "Scan", null),
    report("i", "2026-02-13", "Scan, 13 Feb 2026 (2)", null),
    report("j", "2026-02-14", null, null),
    report("k", "2026-02-14", null, null),
  ]);
  expect(new Set(labels.values()).size).toBe(labels.size);
  expect(labels.get("a")).toBe("10 Feb 2026 · blood panel (20 markers), blood.pdf");
  expect(labels.get("b")).toBe("10 Feb 2026 · blood panel (20 markers), urine.pdf");
  expect(labels.get("c")).toBe("10 Feb 2026 · ultrasound");
  expect(labels.get("d")).toBe("10 Feb 2025");
  expect(labels.get("e")).toBe("Panel, panel.pdf, 11 Feb 2026");
  expect(labels.get("f")).toBe("Panel, panel.pdf, 12 Feb 2026");
  expect(labels.get("g")).toBe("Scan, 13 Feb 2026");
  expect(labels.get("h")).toBe("Scan, 13 Feb 2026 (3)");
  expect(labels.get("i")).toBe("Scan, 13 Feb 2026 (2)");
  expect(labels.get("j")).toBe("14 Feb 2026");
  expect(labels.get("k")).toBe("14 Feb 2026 (2)");
});

test("the compare picker numbers reports by upload time and id while keeping input order", () => {
  const upload = (id: string, minute: string) =>
    ({
      id,
      title: "Scan",
      collectedAt: null,
      createdAt: `2026-02-13T12:${minute}:00Z`,
      fileName: null,
    }) as ReportHeader;
  const labels = reportLabels([upload("a", "01"), upload("c", "00"), upload("b", "00")]);
  expect([...labels]).toEqual([
    ["a", "Scan, Uploaded on 13 Feb 2026 (3)"],
    ["c", "Scan, Uploaded on 13 Feb 2026 (2)"],
    ["b", "Scan, Uploaded on 13 Feb 2026"],
  ]);
});

test("a trend row shows only when it passes every active filter", () => {
  const row = {
    category: "lipids",
    direction: "worsening",
    latestStatus: "watch",
    points: [] as TrendItem["points"],
  } as TrendItem;
  expect(matchesTrend(row, {})).toBe(true);
  expect(matchesTrend(row, { category: "lipids", direction: "worsening", status: "watch" })).toBe(
    true,
  );
  expect(matchesTrend(row, { direction: "worsening", status: "risk" })).toBe(false);
  expect(matchesTrend(row, { category: "kidney", direction: "worsening" })).toBe(false);
  expect(matchesTrend({ ...row, latestStatus: "unknown" }, { status: "watch" })).toBe(false);
});

test("an unchecked comparison can pass the worsening filter but cannot pass the improving filter", () => {
  const row = {
    ...item("Hb", -0.1),
    comparisonUnchecked: true as const,
    precision: 0,
    change: { absolute: -0.01, percent: -0.1 },
  };
  expect(matchesTrend({ ...row, direction: "worsening" }, { direction: "worsening" })).toBe(true);
  expect(matchesTrend({ ...row, direction: "improving" }, { direction: "improving" })).toBe(false);
});

test("a short change hides the percent when the absolute change rounds to zero", () => {
  const change = { absolute: 2.344 - 2.341, percent: 0.1 };
  expect(formatChange(change, 2, "µIU/mL", false, true)).toBe("No change");
});

test("a half-step change stays visible at the marker precision", () => {
  expect(roundsToNoChange(5.46 - 5.41, 1)).toBe(false);
});

test("the direction and filter use the marker precision for a decimal change", () => {
  const row: TrendItem = {
    ...item("LDL", null),
    change: { absolute: 0.3, percent: null },
    precision: 0,
    direction: "worsening",
  };
  expect(displayDirection(row)).toBe("stable");
  expect(matchesTrend(row, { direction: "stable" })).toBe(true);
  expect(matchesTrend(row, { direction: "worsening" })).toBe(false);
  expect(formatChange(row.change, row.precision, "mg/dL")).toBe("+0.3 mg/dL");

  const larger = { ...row, change: { absolute: 0.6, percent: null } };
  expect(displayDirection(larger)).toBe("worsening");
  expect(matchesTrend(larger, { direction: "worsening" })).toBe(true);
});

test("the direction filter matches the word shown for the rounded change", () => {
  const row: TrendItem = {
    ...item("Creatinine", 0.1),
    change: { absolute: 1.346 - 1.344, percent: 0.1 },
    precision: 2,
    direction: "worsening",
  };
  expect(matchesTrend(row, { direction: "stable" })).toBe(true);
  expect(matchesTrend(row, { direction: "worsening" })).toBe(false);
  expect(matchesTrend({ ...row, precision: 3 }, { direction: "worsening" })).toBe(true);
  expect(matchesTrend({ ...row, change: null }, { direction: "worsening" })).toBe(true);
});

const studyPoint: TrendItem["points"][number] = {
  reportId: "report",
  labName: null,
  labChange: false,
  labRange: null,
  calibratedRange: null,
  collectedAt: "2026-02-10",
  createdAt: "2026-02-10T12:00:00Z",
  value: 15,
  status: "optimal",
  sameDay: [],
  linked: false,
  episode: null,
};

const studyWarning: TrendItem = {
  ...item("Liver length", 0),
  category: "studies",
  unit: "cm",
  precision: 1,
  change: { absolute: 0, percent: 0 },
  direction: "worsening",
  latestStatus: "unknown",
  points: [studyPoint, { ...studyPoint, status: "unknown" }],
};

test("a study list keeps the warning when its latest reading is unknown", () => {
  expect(displayDirection(studyWarning)).toBe("worsening");
});

test("a study detail keeps the warning when its previous reading is unknown", () => {
  const detail: TrendDetail = {
    ...studyWarning,
    latestStatus: "optimal",
    points: studyWarning.points.toReversed(),
  };
  expect(displayDirection(detail)).toBe("worsening");
});

test("the worsening filter keeps the rounded warning for an unknown study endpoint", () => {
  expect(matchesTrend(studyWarning, { direction: "worsening" })).toBe(true);
  expect(matchesTrend(studyWarning, { direction: "stable" })).toBe(false);

  const assessed: TrendItem = {
    ...studyWarning,
    latestStatus: "optimal",
    points: [studyPoint, studyPoint],
  };
  expect(displayDirection(assessed)).toBe("stable");
  expect(matchesTrend(assessed, { direction: "worsening" })).toBe(false);
});

test("a marker without a percent keeps its baseline rank above sub-percent changes", () => {
  const sorted = sortTrends([item("Missing", null), item("Zero", 0), item("Small", 0.5)], "change");
  expect(sorted.map(({ name }) => name)).toEqual(["Missing", "Small", "Zero"]);
});
