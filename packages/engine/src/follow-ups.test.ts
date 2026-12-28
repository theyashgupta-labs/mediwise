import { expect, test } from "vitest";
import { findMarker } from "./catalog/index.js";
import { buildFollowUps } from "./follow-ups.js";
import { runEngine } from "./index.js";
import { assess } from "./status.js";

test("Vitamin B12 at 299.9 pg/mL gets a supplement follow-up", () => {
  const entry = findMarker("Vitamin B12")!;
  const b12 = assess(
    { entry, value: 299.9, unit: entry.unit, canonical: true },
    { ageYears: 40, sex: "male", ancestry: "european" },
  );
  expect(buildFollowUps([b12], [])).toContainEqual(
    expect.objectContaining({ kind: "supplement", markerKey: "vitamin_b12" }),
  );
});

test("ferritin between reversed lab bounds gets no supplement follow-up", () => {
  const output = runEngine({
    profile: { ageYears: 40, sex: "other", ancestry: "unknown" },
    values: [{ rawName: "Ferritin", value: 20, unit: "ng/mL", labLow: 30, labHigh: 13 }],
  });
  expect(output.markers[0]).toMatchObject({ status: "unknown", calibrated: null });
  expect(output.followUps.filter(({ markerKey }) => markerKey === "ferritin")).toEqual([]);
});
