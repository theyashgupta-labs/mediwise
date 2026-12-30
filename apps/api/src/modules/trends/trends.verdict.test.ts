import { expect, test } from "vitest";
import { verdictChange } from "./trends.service.js";

test("calcium crossing from high to low worsens at both risk and watch status", () => {
  const reading = {
    markerKey: "calcium",
    unit: "mg/dL",
    calibratedLow: 8.6,
    calibratedHigh: 10.2,
    from: 14,
    to: 5.5,
  };
  expect(verdictChange("risk", "risk", reading)).toBe("worsened");
  expect(verdictChange("watch", "watch", { ...reading, from: 10.5, to: 8.4 })).toBe("worsened");
  expect(verdictChange("optimal", "optimal", { ...reading, from: 9.5, to: 9.4 })).toBe("same");
});
