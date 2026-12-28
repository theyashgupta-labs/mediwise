import { expect, test } from "vitest";
import { computeChange, verdictChange } from "./trends.service.js";

test("the change keeps the decimals of the stored values, whatever the display precision", () => {
  expect(computeChange(41.1, 47.3)).toEqual({ absolute: 6.2, percent: 15.1 });
  expect(computeChange(0, 2)).toEqual({ absolute: 2, percent: null });
});

test("a status the engine did not give counts as the same", () => {
  expect(verdictChange("unknown", "risk")).toBe("same");
  expect(verdictChange("risk", "watch")).toBe("improved");
});

test("a risk to watch swing across the optimal range worsens the verdict", () => {
  const reading = {
    markerKey: "calcium",
    unit: "mg/dL",
    from: 14,
    to: 8.5,
    calibratedLow: 8.6,
    calibratedHigh: 10.2,
  };
  expect(verdictChange("risk", "watch", reading)).toBe("worsened");
  expect(verdictChange("risk", "watch", { ...reading, to: 10.5 })).toBe("improved");
});
