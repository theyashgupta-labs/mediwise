import { expect, test } from "vitest";
import { pickMarkers } from "./readings.js";

test("a flagged ESR with a bound is comparable but an unchecked fluid result is not", () => {
  const fluid = {
    markerKey: "esr",
    unit: "mm/1st hr",
    value: 1,
    status: null,
    calibratedHigh: null,
  };
  const blood = { ...fluid, value: 10, calibratedHigh: 15 };
  expect(pickMarkers({ markers: [fluid] }).get("esr")?.value).toBeUndefined();
  expect(pickMarkers({ markers: [fluid, blood] }).get("esr")?.value).toBe(10);
});
