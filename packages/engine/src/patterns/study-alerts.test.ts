import { expect, test } from "vitest";
import { alertLine, studyAlertTexts } from "./study-alerts.js";

const xray = {
  id: "xray",
  kind: "xray",
  bodyRegion: "Chest",
  measurements: [],
  result: null,
  impression: null,
};

test("a wrapped positive finding keeps its sentence after a negated line", () => {
  const findings = "Consolidation: None.\nRight pleural\neffusion.";
  const { texts, fromFindings } = studyAlertTexts({ ...xray, findings });
  expect(fromFindings).toBe(true);
  expect(alertLine(texts)).toBe("Right pleural effusion.");
});

test.each(["result", "impression"] as const)(
  "the original alert rules still apply to a printed %s",
  (field) => {
    const printed = "Focal lesion is not seen.";
    const { texts, fromFindings } = studyAlertTexts({
      ...xray,
      [field]: printed,
      findings: "Right pleural effusion.",
    });
    expect(fromFindings).toBe(false);
    expect(alertLine(texts)).toBe(alertLine([printed]));
  },
);
