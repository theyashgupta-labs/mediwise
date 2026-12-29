import { expect, test } from "vitest";
import {
  derived,
  findMarker,
  hindiSentences,
  markers,
  markerText,
  studyMarkers,
  textLocales,
  type Marker,
} from "./catalog/index.js";
import { buildFollowUps, followUpTemplates } from "./follow-ups.js";
import { forbiddenWords } from "./forbidden-words.js";
import { runEngine } from "./index.js";
import { localizeFollowUp } from "./localize.js";
import { assess } from "./status.js";

const entries = [...markers, ...derived, ...studyMarkers];
const kinds = ["supplement", "retest", "measure"] as const;
const doseWords = new Set(
  ["dose", "doses", "खुराक", "डोज", "डोज़"].map((word) => word.normalize("NFC")),
);
const sentences = entries.flatMap((entry) =>
  textLocales.flatMap((locale) => {
    const text = markerText(entry, locale);
    return [
      text.description,
      text.whatItIs,
      text.whyItMatters,
      text.whatMovesIt,
      text.southAsianNote ?? "",
    ].flatMap(hindiSentences);
  }),
);

function catalogProse(next: string) {
  return sentences.filter((sentence) => next.includes(sentence));
}

test("the prose check detects the old LDL retest instruction", () => {
  const ldl = markers.find((entry) => entry.key === "ldl_cholesterol")!;
  const next = `${ldl.whatMovesIt} Book a retest in 8 to 12 weeks. Take both reports to your doctor.`;
  expect(catalogProse(next)).toEqual(expect.arrayContaining(hindiSentences(ldl.whatMovesIt)));
});

test("the supplement next step asks about suitability and keeps the retest interval", () => {
  const b12 = findMarker("Vitamin B12")!;
  expect(followUpTemplates.supplement(b12).next).toBe(
    "Ask your doctor if a supplement is right for you. Retest in 8 to 12 weeks.",
  );
});

test("each Hindi template gives the fixed next step for LDL cholesterol", () => {
  const ldl = markers.find((entry) => entry.key === "ldl_cholesterol")!;
  const expected = {
    supplement:
      "डॉक्टर से पूछें कि क्या सप्लीमेंट आपके लिए ठीक है। 8 से 12 हफ़्ते में दोबारा टेस्ट करें।",
    retest: "8 से 12 हफ़्ते में दोबारा टेस्ट बुक करें। दोनों रिपोर्ट अपने डॉक्टर को दिखाएँ।",
    measure: "अपने अगले ब्लड टेस्ट में LDL cholesterol का टेस्ट माँगें।",
  };
  for (const kind of kinds) {
    const row = { kind, markerKey: ldl.key, ...followUpTemplates[kind](ldl) };
    expect(localizeFollowUp(row, "hi").next).toBe(expected[kind]);
  }
});

test.each(entries)("$key needs only its name for the next step", (entry) => {
  const stub = { name: entry.name } as Marker;
  for (const template of Object.values(followUpTemplates)) {
    expect(template(stub).next).toBe(template(entry).next);
  }
});

test.each(entries)("$key next steps omit catalog prose and medicine words", (entry) => {
  const steps = kinds.flatMap((kind) => {
    const row = { kind, markerKey: entry.key, ...followUpTemplates[kind](entry) };
    return [row.next, localizeFollowUp(row, "hi").next];
  });
  for (const locale of textLocales) {
    for (const rule of markerText(entry, locale).textRuleFollowUps ?? []) steps.push(rule.next);
  }
  for (const next of steps) {
    expect(catalogProse(next), next).toEqual([]);
    const words = forbiddenWords(next).filter((word) => !doseWords.has(word.normalize("NFC")));
    expect(words, next).toEqual([]);
  }
});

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
