import { expect, test } from "vitest";
import { forbiddenWords } from "./forbidden-words.js";
import { localizeVerdict } from "./localize.js";
import { hasUncheckedPages, uncheckedVerdict, verdictCaveats } from "./verdict.js";

test.each([
  [1, "We could not check 1 page.", "हम रिपोर्ट का 1 पेज नहीं जाँच सके।"],
  [2, "We could not check 2 pages.", "हम रिपोर्ट के 2 पेज नहीं जाँच सके।"],
] as const)("the headline keeps the warning for %i unreadable pages", (count, warning, hindi) => {
  const verdict = uncheckedVerdict(count, true);
  expect(verdictCaveats(verdict)).toEqual([
    "We could not check any marker on this report against a calibrated range.",
    "Ask your doctor about each other value outside its calibrated range.",
    warning,
  ]);
  expect(localizeVerdict(warning, "hi")).toBe(hindi);
  expect(forbiddenWords(warning)).toEqual([]);
  expect(forbiddenWords(hindi)).toEqual([]);
});

test.each([
  ["We could not check 1 study page.", "We could not check 1 page."],
  ["We could not check 2 study pages.", "We could not check 2 pages."],
] as const)("saved and current verdicts keep the same warning as %s", (saved, current) => {
  const summary = "1 of 1 markers sit in your calibrated ranges.";
  for (const sentence of [saved, current]) {
    const verdict = `${summary} ${sentence}`;
    expect(hasUncheckedPages(verdict)).toBe(true);
    expect(verdictCaveats(verdict)).toEqual([sentence]);
  }
  expect(localizeVerdict(`${summary} ${current}`, "hi")).toBe(
    localizeVerdict(`${summary} ${saved}`, "hi"),
  );
});
