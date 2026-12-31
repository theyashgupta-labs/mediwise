import { randomUUID } from "node:crypto";
import { expect, test } from "vitest";
import { db } from "./client.js";
import { denseHistoryReports, insertDenseHistory } from "./dense-history.js";
import { listRawCountUnits } from "./list-raw-count-units.js";
import { reportMarkers } from "./schema.js";

test("the dry run returns only ids and raw count units and leaves the rows intact", async () => {
  const report = denseHistoryReports("2026-04-05")[0]!;
  const { reportIds } = await insertDenseHistory(randomUUID(), [report]);
  const reportId = reportIds[0]!;
  const matching = [
    ["wbc_count", "/cu.mm"],
    ["platelet_count", "Lakhs / Cu.mm"],
    ["neutrophils_pct", "× 10³/µL"],
    ["rbc_count", "x10^6/uL"],
    ["wbc_count", "10^3/cumm"],
    ["wbc_count", "K/cumm"],
    ["wbc_count", " k / CuMm "],
    ["rbc_count", "M/cumm"],
    ["rbc_count", " m / CUMM "],
    ["rbc_count", "million/cumm"],
    ["rbc_count", " MiLlIoN / CuMm "],
    ["platelet_count", "lakh/cumm"],
    ["platelet_count", " LaKh / CUMM "],
    ["eosinophils_abs", "x10^3/mm3"],
    ["eosinophils_abs", " X 10 ^ 3 / Mm3 "],
  ] as const;
  const excluded = [
    ["wbc_count", "10^3/µL"],
    ["hemoglobin", "/cu.mm"],
    ["hemoglobin", "K/cumm"],
    ["neutrophils_pct", "%"],
    ["wbc_count", "K/mm3"],
    ["wbc_count", "K/cumm2"],
    ["rbc_count", "M/cumm extra"],
    ["rbc_count", "mill/cumm"],
    ["rbc_count", "millions/cumm"],
    ["wbc_count", "thousand/cumm"],
    ["wbc_count", "10^3/mm3"],
    ["rbc_count", "x10^6/mm3"],
    ["wbc_count", "x10^3/mm2"],
    ["wbc_count", "x10^3/mm3extra"],
    ["wbc_count", "/cumm"],
  ] as const;
  const rows = [...matching, ...excluded].map(([markerKey, unit]) => ({
    id: randomUUID(),
    reportId,
    rawName: "Example",
    markerKey,
    unit,
    value: 123,
    printedUnit: "K/cumm",
  }));
  await db.transaction(async (tx) => {
    await tx.insert(reportMarkers).values(rows);
    const expected = rows.slice(0, matching.length).map(({ id, unit }) => ({ id, reportId, unit }));
    const listed = async () =>
      (await listRawCountUnits(tx)).filter((item) => rows.some(({ id }) => id === item.id));
    const result = await listed();
    expect(result).toHaveLength(expected.length);
    expect(result).toEqual(expect.arrayContaining(expected));
    expect(await listed()).toEqual(result);
  });
});
