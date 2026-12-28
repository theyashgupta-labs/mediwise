import { expect, test } from "vitest";
import { findMarker } from "./catalog/index.js";
import { buildFollowUps } from "./follow-ups.js";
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
