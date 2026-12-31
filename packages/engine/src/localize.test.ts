import { describe, expect, test } from "vitest";
import { hindiCopyProblems, markers } from "./catalog/index.js";
import { methodNote, openFindingFallback, uncheckedComparisonNote } from "./findings.js";
import { followUpTemplates } from "./follow-ups.js";
import { runEngine } from "./index.js";
import {
  categoryLabel,
  localizeAlertText,
  localizeFollowUp,
  localizeSharedText,
  localizeVerdict,
  reportVerdict,
} from "./localize.js";
import { links, patterns } from "./patterns/catalog.js";

const profile = { ageYears: 40, sex: "male" as const, ancestry: "south_asian" as const };

test("a rebuilt worsening finding keeps the marker name in Hindi", () => {
  expect(
    localizeSharedText("Calcium got worse. Ask your doctor what could explain this change."),
  ).toBe("Calcium का नतीजा पहले से ज़्यादा खराब है। अपने डॉक्टर से पूछें कि इस बदलाव की वजह क्या हो सकती है।");
});

test("a rebuilt finding keeps the lab method warning in Hindi", () => {
  const text = "Calcium got worse. Ask your doctor what could explain this change.";
  const note =
    "Different labs measured these values, so the method may differ. Compare them with care.";
  expect(localizeSharedText(`${text} ${note}`)).toBe(
    `${localizeSharedText(text)} अलग-अलग लैब ने ये वैल्यू मापी हैं। जाँच का तरीका अलग हो सकता है। ध्यान से तुलना करें।`,
  );
});

test("a rebuilt worsening finding translates the unchecked warning before the lab method note", () => {
  const text = "Hemoglobin got worse. Ask your doctor what could explain this change.";
  const unchecked =
    "MediWise could not check one of these results against a range, so this change may not be real. Ask your doctor to check both results.";
  const method =
    "Different labs measured these values, so the method may differ. Compare them with care.";
  const hindi =
    "Hemoglobin का नतीजा पहले से ज़्यादा खराब है। अपने डॉक्टर से पूछें कि इस बदलाव की वजह क्या हो सकती है।";
  const uncheckedHindi =
    "MediWise इनमें से एक नतीजे को रेंज से नहीं जाँच सका, इसलिए यह बदलाव असली न भी हो। अपने डॉक्टर से दोनों नतीजे जाँचने को कहें।";
  const methodHindi = "अलग-अलग लैब ने ये वैल्यू मापी हैं। जाँच का तरीका अलग हो सकता है। ध्यान से तुलना करें।";

  expect(localizeSharedText(`${text} ${unchecked}`)).toBe(`${hindi} ${uncheckedHindi}`);
  expect(localizeSharedText(`${text} ${unchecked} ${method}`)).toBe(
    `${hindi} ${uncheckedHindi} ${methodHindi}`,
  );
});

test("a reopened fallback translates the caveat and optional method note in Hindi", () => {
  const hindi = "इस रिपोर्ट में यह नतीजा है। इस नतीजे के बारे में अपने डॉक्टर से पूछें।";
  const uncheckedHindi =
    "MediWise इनमें से एक नतीजे को रेंज से नहीं जाँच सका, इसलिए यह बदलाव असली न भी हो। अपने डॉक्टर से दोनों नतीजे जाँचने को कहें।";
  const methodHindi = "अलग-अलग लैब ने ये वैल्यू मापी हैं। जाँच का तरीका अलग हो सकता है। ध्यान से तुलना करें।";
  const withCaveat = `${openFindingFallback} ${uncheckedComparisonNote}`;
  const methodOnly = `${openFindingFallback} ${methodNote}`;

  expect(localizeSharedText(withCaveat)).toBe(`${hindi} ${uncheckedHindi}`);
  expect(localizeSharedText(`${withCaveat} ${methodNote}`)).toBe(
    `${hindi} ${uncheckedHindi} ${methodHindi}`,
  );
  expect(localizeSharedText(methodOnly)).toBe(`${hindi} ${methodHindi}`);
});

describe("verdict", () => {
  test("each verdict form has a Hindi form with the same numbers and the marker name as printed", () => {
    const verdicts = [
      "We could not check any marker on this report against a calibrated range.",
      "All 12 markers sit in your calibrated ranges. Nothing needs to move first.",
      "67 of 81 markers sit in your calibrated ranges. LDL cholesterol is the one to move first.",
    ];
    const hindi = verdicts.map((verdict) => localizeVerdict(verdict, "hi"));
    expect(hindi[2]).toBe(
      "81 में से 67 मार्कर आपकी कैलिब्रेटेड रेंज में हैं। सबसे पहले LDL cholesterol पर काम करें।",
    );
    verdicts.forEach((verdict, i) => {
      expect(hindiCopyProblems(hindi[i]!, verdict, ["LDL cholesterol"])).toEqual([]);
    });
  });

  test.each([
    [
      "1 of 1 markers sit in your calibrated ranges. We could not check 1 study page.",
      "1 में से 1 मार्कर आपकी कैलिब्रेटेड रेंज में हैं। हम रिपोर्ट का 1 पेज नहीं जाँच सके।",
    ],
    ["Markers that we could not check: 2.", "हम 2 मार्कर नहीं जाँच सके।"],
    [
      "Ask your doctor about each other value outside its calibrated range.",
      "बाकी वैल्यू में से जो भी अपनी कैलिब्रेटेड रेंज से बाहर है, उसके बारे में अपने डॉक्टर से पूछें।",
    ],
    [
      "We could not check any marker on this report against a calibrated range. We could not check 2 study pages.",
      "हम इस रिपोर्ट का कोई मार्कर कैलिब्रेटेड रेंज से नहीं जाँच सके। हम रिपोर्ट के 2 पेज नहीं जाँच सके।",
    ],
    [
      "2 of 2 markers sit in your calibrated ranges. Markers that we could not check: 1. We could not check 1 study page.",
      "2 में से 2 मार्कर आपकी कैलिब्रेटेड रेंज में हैं। हम 1 मार्कर नहीं जाँच सके। हम रिपोर्ट का 1 पेज नहीं जाँच सके।",
    ],
    [
      "2 of 2 markers sit in your calibrated ranges. Ask your doctor about each other value outside its calibrated range.",
      "2 में से 2 मार्कर आपकी कैलिब्रेटेड रेंज में हैं। बाकी वैल्यू में से जो भी अपनी कैलिब्रेटेड रेंज से बाहर है, उसके बारे में अपने डॉक्टर से पूछें।",
    ],
    [
      "2 of 2 markers sit in your calibrated ranges. Ask your doctor about each other value outside its calibrated range. Markers that we could not check: 1.",
      "2 में से 2 मार्कर आपकी कैलिब्रेटेड रेंज में हैं। बाकी वैल्यू में से जो भी अपनी कैलिब्रेटेड रेंज से बाहर है, उसके बारे में अपने डॉक्टर से पूछें। हम 1 मार्कर नहीं जाँच सके।",
    ],
    [
      "2 of 2 markers sit in your calibrated ranges. Markers that we could not check: 1.",
      "2 में से 2 मार्कर आपकी कैलिब्रेटेड रेंज में हैं। हम 1 मार्कर नहीं जाँच सके।",
    ],
    [
      "1 of 3 markers sit in your calibrated ranges. LDL cholesterol is the one to move first. Markers that we could not check: 2.",
      "3 में से 1 मार्कर आपकी कैलिब्रेटेड रेंज में हैं। सबसे पहले LDL cholesterol पर काम करें। हम 2 मार्कर नहीं जाँच सके।",
    ],
    [
      "Markers in your calibrated ranges: 1 of 2. Ask your doctor to read the full report.",
      "2 में से 1 मार्कर आपकी कैलिब्रेटेड रेंज में हैं। अपने डॉक्टर से पूरी रिपोर्ट पढ़ने को कहें।",
    ],
    [
      "Markers in your calibrated ranges: 0 of 2. Ask your doctor to read the full report. Markers that we could not check: 3.",
      "2 में से 0 मार्कर आपकी कैलिब्रेटेड रेंज में हैं। अपने डॉक्टर से पूरी रिपोर्ट पढ़ने को कहें। हम 3 मार्कर नहीं जाँच सके।",
    ],
  ])("Hindi preserves the counts and advice in %s", (english, hindi) => {
    expect(localizeVerdict(english, "hi")).toBe(hindi);
    expect(hindiCopyProblems(hindi, english)).toEqual([]);
  });

  test("an English verdict and an unknown text pass through unchanged", () => {
    const verdict = runEngine({
      profile,
      values: [{ rawName: "LDL", markerKey: "ldl_cholesterol", value: 180, unit: "mg/dL" }],
    }).verdict;
    expect(localizeVerdict(verdict, "en")).toBe(verdict);
    expect(localizeVerdict("Something else.", "hi")).toBe("Something else.");
  });
});

describe("follow-ups", () => {
  const { followUps } = runEngine({
    profile,
    values: [
      { rawName: "Vitamin D", markerKey: "vitamin_d", value: 8, unit: "ng/mL" },
      { rawName: "Anti HBs", markerKey: "anti_hbs", value: "<2.0", unit: "text" },
    ],
  });

  test("every follow-up kind and a text rule follow-up get Hindi copy that follows the copy rules", () => {
    expect(followUps.map(({ kind }) => kind)).toEqual(
      expect.arrayContaining(["supplement", "retest", "measure"]),
    );
    for (const followUp of followUps) {
      const hindi = localizeFollowUp(followUp, "hi");
      for (const part of ["title", "why", "next"] as const) {
        expect(hindi[part]).not.toBe(followUp[part]);
        expect(hindiCopyProblems(hindi[part], followUp[part])).toEqual([]);
      }
    }
  });

  test("a child gets the same supplement and retest advice as an adult and no measure items", () => {
    const values = [
      { rawName: "Vitamin D", value: 8, unit: "ng/mL", labLow: 20 },
      { rawName: "Anti HBs", markerKey: "anti_hbs", value: "<2.0", unit: "text" },
    ];
    const child = runEngine({ profile: { ...profile, ageYears: 17 }, values });
    const adult = runEngine({ profile: { ...profile, ageYears: 18 }, values });
    expect(adult.followUps).toEqual(followUps);
    expect(child.followUps.map(({ kind }) => kind)).toEqual(["supplement", "retest", "retest"]);
    const advice = adult.followUps.filter(({ kind }) => kind !== "measure");
    expect(child.followUps).toEqual(advice);
    expect(child.followUps.map((item) => localizeFollowUp(item, "hi"))).toEqual(
      advice.map((item) => localizeFollowUp(item, "hi")),
    );
  });

  test("an English follow-up is returned as stored", () => {
    for (const followUp of followUps) expect(localizeFollowUp(followUp, "en")).toBe(followUp);
  });

  test("an old English retest keeps its title and reason when the marker name changes", () => {
    const ldl = markers.find((entry) => entry.key === "ldl_cholesterol")!;
    const next = "Book a retest in 8 to 12 weeks. Take both reports to your doctor.";
    const stored = {
      kind: "retest" as const,
      markerKey: ldl.key,
      title: "Retest LDL in 8 to 12 weeks",
      why: "Your LDL was high.",
      next: `${ldl.whatMovesIt} ${next}`,
    };
    expect(localizeFollowUp(stored, "en")).toEqual({ ...stored, next });
  });

  test("both locales keep the stored instruction when a text rule title changes", () => {
    const rule = followUps.find((item) => item.markerKey === "anti_hbs")!;
    const stored = { ...rule, next: "Ask about a booster." };
    const older = { ...stored, title: "Previous booster question" };
    expect(localizeFollowUp(stored, "en")).toBe(stored);
    expect(localizeFollowUp(older, "en")).toBe(older);
    expect(localizeFollowUp(older, "hi")).toBe(older);
  });

  test("a reader without stored instructions can match a renamed rule by its reason", () => {
    const { kind, markerKey, why } = followUps.find((item) => item.markerKey === "anti_hbs")!;
    const row = { kind, markerKey, why, title: "Previous booster question" };
    expect(localizeFollowUp(row, "en").next).toBe("Ask your doctor about a booster dose.");
    expect(localizeFollowUp(row, "hi").next).toBe("बूस्टर डोज़ के बारे में अपने डॉक्टर से पूछें।");
  });

  test("an English template still gets a new next step when its marker has text rules", () => {
    const marker = markers.find((entry) => entry.key === "anti_hbs")!;
    const stored = {
      ...followUpTemplates.measure(marker),
      kind: "measure" as const,
      markerKey: marker.key,
      next: marker.whatItIs,
    };
    expect(localizeFollowUp(stored, "en").next).toBe(
      `Ask for ${marker.name} at your next blood test.`,
    );
  });

  test.each(["unknown_key", null])("key %s keeps the row with safe advice", (markerKey) => {
    const stored = { ...followUps[0]!, markerKey, next: "Aspirin 75 mg." };
    expect(localizeFollowUp(stored, "en")).toEqual({
      ...stored,
      next: "Ask your doctor to read the full report.",
    });
    expect(localizeFollowUp(stored, "hi")).toEqual({
      ...stored,
      next: "अपने डॉक्टर से पूरी रिपोर्ट पढ़ने को कहें।",
    });
  });
});

test.each([...patterns, ...links])("a Hindi share keeps the questions for $key", (pattern) => {
  for (const english of pattern.askDoctor) {
    const hindi = localizeSharedText(english);
    expect(hindi).not.toBe(english);
    expect(hindi).not.toBe("मैं अपने डॉक्टर से क्या पूछूँ?");
    expect(hindiCopyProblems(hindi, english)).toEqual([]);
  }
});

test.each([
  "A printed title",
  "The lab printed 14 mg/dL.",
  "What does this line mean?",
  "Ask your doctor about a line in your notes.",
])("the Hindi templates preserve unrecognized text %s", (text) => {
  expect(localizeSharedText(text)).toBe(text);
});

describe("labels and alerts", () => {
  test("category labels are English for English and Devanagari for Hindi", () => {
    expect(categoryLabel("lipids", "en")).toBe("Cholesterol and lipids");
    expect(categoryLabel("lipids", "hi")).toMatch(/\p{Script=Devanagari}/u);
  });

  test("the alert headline names each study kind in Hindi", () => {
    const english = "Ask your doctor about a line in your X-ray and ultrasound reports.";
    expect(localizeAlertText(english, "hi")).toBe(
      "अपनी X-ray और अल्ट्रासाउंड रिपोर्ट की एक लाइन के बारे में डॉक्टर से पूछें।",
    );
    expect(localizeAlertText(english, "en")).toBe(english);
  });

  test("the Hindi alert body asks the reader to ask a doctor about the printed line", () => {
    const english =
      "Your ultrasound report prints this line. Ask your doctor about this line of the report.";
    const hindi = localizeAlertText(english, "hi");
    expect(hindi).toBe("आपकी अल्ट्रासाउंड रिपोर्ट में यह लाइन छपी है। इस लाइन के बारे में अपने डॉक्टर से पूछें।");
    expect(hindiCopyProblems(hindi, english)).toEqual([]);
    expect(localizeAlertText(english, "en")).toBe(english);
  });

  test("the reopened alert question keeps the printed line in quotes in Hindi", () => {
    const line = "Left lung: 6.5 mm nodule.";
    const english = `My CT scan report says: "${line}" What does this line mean for me?`;
    const hindi = localizeAlertText(english, "hi");
    expect(hindi).toBe(`मेरी CT स्कैन रिपोर्ट में लिखा है: "${line}" मेरे लिए इस लाइन का क्या मतलब है?`);
    expect(hindiCopyProblems(hindi, english)).toEqual([]);
    expect(localizeAlertText(english, "en")).toBe(english);
  });
});

const uncheckedMarkers = "We could not check any marker on this report against a calibrated range.";
const uncheckedReport = [
  uncheckedMarkers,
  "Ask your doctor about each other value outside its calibrated range.",
  "We could not check 1 study page.",
].join(" ");
const otherFinding = { kind: "risk", severity: "watch" } as const;

test("English distinguishes other values from unchecked markers and keeps the unread page", () => {
  const warning =
    "At least one other value is outside its calibrated range. Ask your doctor to read the full report.";
  const advice =
    "Ask your doctor about the other values in the findings that are outside their calibrated ranges.";
  const page = "We could not check 1 study page.";
  expect(reportVerdict(uncheckedReport, [otherFinding], "en")).toBe(
    `${uncheckedMarkers} ${advice} ${warning} ${page}`,
  );
  expect(reportVerdict(uncheckedReport, [], "en")).toBe(`${uncheckedMarkers} ${warning} ${page}`);
});

test("Hindi distinguishes other values from unchecked markers and keeps the unread page", () => {
  const first = "हम इस रिपोर्ट का कोई मार्कर कैलिब्रेटेड रेंज से नहीं जाँच सके।";
  const warning = "कम से कम एक अन्य वैल्यू अपनी कैलिब्रेटेड रेंज से बाहर है। अपने डॉक्टर से पूरी रिपोर्ट पढ़ने को कहें।";
  const advice = "नतीजों में दी गई जो अन्य वैल्यू अपनी कैलिब्रेटेड रेंज से बाहर हैं, उनके बारे में अपने डॉक्टर से पूछें।";
  const page = "हम रिपोर्ट का 1 पेज नहीं जाँच सके।";
  expect(reportVerdict(uncheckedReport, [otherFinding], "hi")).toBe(
    `${first} ${advice} ${warning} ${page}`,
  );
  expect(reportVerdict(uncheckedReport, [], "hi")).toBe(`${first} ${warning} ${page}`);
});

test("repeat advice points to the findings and keeps both unchecked counts", () => {
  const text = [
    "1 of 1 markers sit in your calibrated ranges.",
    "Ask your doctor about each other value outside its calibrated range.",
    "Markers that we could not check: 2.",
    "We could not check 1 study page.",
  ].join(" ");
  const finding = { kind: "risk", severity: "watch" } as const;
  const english = reportVerdict(text, [finding], "en");
  const hindi = reportVerdict(text, [finding], "hi");
  expect(english).toContain("values in the findings");
  expect(english).toContain("At least one value is outside its calibrated range.");
  expect(english).toContain("Ask your doctor to read the full report.");
  expect(hindi).toContain("कम से कम एक वैल्यू");
  expect(hindi).toContain("पूरी रिपोर्ट");
  expect(english).toContain("Markers that we could not check: 2.");
  expect(english).toContain("We could not check 1 study page.");
  expect(hindi).toContain("नतीजों");
  expect(hindi).toContain("2 मार्कर");
  expect(hindi).toContain("1 पेज");
});

test("the Hindi partial warning stays between the advice and all three counts", () => {
  const verdict =
    "0 of 1 markers sit in your calibrated ranges. Hemoglobin is the one to move first. Ask your doctor about each other value outside its calibrated range. We could not check every value on this report. Markers that we could not check: 2. Lab ranges that we could not read: 1. We could not check 1 page.";
  expect(localizeVerdict(verdict, "hi")).toBe(
    "1 में से 0 मार्कर आपकी कैलिब्रेटेड रेंज में हैं। सबसे पहले Hemoglobin पर काम करें। बाकी वैल्यू में से जो भी अपनी कैलिब्रेटेड रेंज से बाहर है, उसके बारे में अपने डॉक्टर से पूछें। हम इस रिपोर्ट का हर मान नहीं जाँच सके। हम 2 मार्कर नहीं जाँच सके। हम लैब की 1 रेंज नहीं पढ़ सके। हम रिपोर्ट का 1 पेज नहीं जाँच सके।",
  );
});

test("the extra watch title keeps the value and unit in Hindi", () => {
  expect(localizeSharedText("Body mass index 24 kg/m² needs attention")).toBe(
    "Body mass index 24 kg/m² पर ध्यान दें",
  );
});
