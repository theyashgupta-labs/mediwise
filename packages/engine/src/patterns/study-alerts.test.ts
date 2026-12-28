import { expect, test } from "vitest";
import { alertLine, studyAlertLine } from "./study-alerts.js";

const xray = {
  id: "xray",
  kind: "xray",
  bodyRegion: "Chest",
  measurements: [],
  result: null,
  impression: null,
};

test.each(["result", "impression"] as const)(
  "the shared helper keeps the original alert rules for a printed %s",
  (field) => {
    for (const printed of [
      "Focal lesion is not seen.",
      "Right renal cyst of three cm.",
      "Right renal cyst of four and a half centimetres.",
      "Right renal cyst of two cm.",
      "No renal cyst of four cm.",
      "Right renal cyst of four cm. Suspicious mass in liver.",
    ]) {
      const study = { ...xray, [field]: printed };
      expect(studyAlertLine(study)).toEqual({ line: alertLine([printed]), fromFindings: false });
    }
  },
);

test("a result with a cyst size in words takes precedence over an X-ray finding", () => {
  const result = "Right renal cyst of four cm.";
  const study = { ...xray, result, findings: "Right pleural effusion." };
  expect(studyAlertLine(study)).toEqual({ line: result, fromFindings: false });
});

test("a printed alert in the impression still precedes a size in words in the result", () => {
  const result = "Right renal cyst of four cm.";
  const impression = "Suspicious mass in liver.";
  expect(studyAlertLine({ ...xray, result, impression })).toEqual({
    line: impression,
    fromFindings: false,
  });
});
