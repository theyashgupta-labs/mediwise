import { randomUUID } from "node:crypto";
import { expect, test } from "vitest";
import { denseHistoryReports, insertDenseHistory } from "../../db/dense-history.js";
import { listDatedReports, listReportsAfter } from "./links.repo.js";

test("only unchecked count and differential keys extend the repeat query past day 30", async () => {
  const base = denseHistoryReports("2026-01-01")[0]!;
  const keys = [
    "hemoglobin",
    "glucose_fasting",
    "wbc_count",
    "rbc_count",
    "platelet_count",
    "neutrophils_abs",
    "lymphocytes_pct",
  ];
  const history = keys.map((markerKey, index) => ({
    ...base,
    collectedAt: `2026-0${index + 1}-01`,
    markers: [
      {
        ...base.markers[0]!,
        markerKey,
        value: 4,
        unit: "/cu.mm",
        status: null,
        calibratedLow: null,
        calibratedHigh: null,
      },
    ],
  }));
  const { profileId, reportIds } = await insertDenseHistory(randomUUID(), history);
  const after = await listReportsAfter(profileId, reportIds[0]!, "2026-01-01", 30);
  const dated = await listDatedReports(profileId);
  const expected = reportIds.slice(2).sort();
  expect(after.map(({ id }) => id).sort()).toEqual(expected);
  const candidates = dated.filter((row) => row.uncheckedNumber);
  expect(candidates.map(({ id }) => id).sort()).toEqual(expected);
});
