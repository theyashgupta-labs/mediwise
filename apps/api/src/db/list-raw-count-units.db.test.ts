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
  const rows = (
    [
      ["wbc_count", "/cu.mm"],
      ["platelet_count", "Lakhs / Cu.mm"],
      ["neutrophils_pct", "× 10³/µL"],
      ["rbc_count", "x10^6/uL"],
      ["wbc_count", "10^3/cumm"],
      ["wbc_count", "10^3/µL"],
      ["hemoglobin", "/cu.mm"],
      ["neutrophils_pct", "%"],
      ["wbc_count", "/cumm"],
    ] as const
  ).map(([markerKey, unit]) => ({
    id: randomUUID(),
    reportId,
    rawName: "Example",
    markerKey,
    unit,
    value: 123,
    printedUnit: "/cu.mm",
  }));
  await db.transaction(async (tx) => {
    await tx.insert(reportMarkers).values(rows);
    const expected = rows.slice(0, 5).map(({ id, unit }) => ({ id, reportId, unit }));
    const listed = async () =>
      (await listRawCountUnits(tx)).filter((item) => rows.some(({ id }) => id === item.id));
    const result = await listed();
    expect(result).toHaveLength(expected.length);
    expect(result).toEqual(expect.arrayContaining(expected));
    expect(await listed()).toEqual(result);
  });
});
