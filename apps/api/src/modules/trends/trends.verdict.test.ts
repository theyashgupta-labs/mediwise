import { expect, test } from "vitest";
import { verdictChange } from "./trends.service.js";

test("year review keeps equal statuses unchanged", () => {
  const reading = {
    markerKey: "calcium",
    unit: "mg/dL",
    calibratedLow: 8.6,
    calibratedHigh: 10.2,
    from: 14,
    to: 5.5,
  };
  expect(verdictChange("risk", "risk", reading)).toBe("same");
  expect(verdictChange("watch", "watch", { ...reading, from: 10.5, to: 8.4 })).toBe("same");
  expect(verdictChange("optimal", "optimal", { ...reading, from: 9.5, to: 9.4 })).toBe("same");
});
