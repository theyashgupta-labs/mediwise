import { catalogWithStudiesByKey, categories, hindiSentences } from "./catalog/index.js";
import type { Category, Marker } from "./catalog/schema.js";
import {
  bloodSugarText,
  type FollowUpText,
  markerText,
  patternText,
  resultQuestion,
  type TextLocale,
} from "./catalog/text.js";
import { alertHeadlineStart, methodNote, openFindingFallback } from "./findings.js";
import { followUpTemplates } from "./follow-ups.js";
import { isPrintedSpelling } from "./normalise.js";
import { links, patterns } from "./patterns/catalog.js";
import type { FindingKind, FindingSeverity, FollowUpKind } from "./types.js";
import {
  doctorAdvice,
  partialCheckWarning,
  studyPageWarning,
  unreadableRangeWarning,
  urgentRepeatWarning,
} from "./verdict.js";

const hindiCategoryLabels: Record<Category, string> = {
  metabolic: "ब्लड शुगर",
  lipids: "कोलेस्ट्रॉल और लिपिड",
  cardiac: "दिल",
  inflammation: "सूजन",
  liver: "लिवर",
  kidney: "किडनी",
  thyroid: "थायरॉइड",
  vitamins: "विटामिन",
  iron: "आयरन",
  blood_count: "ब्लड काउंट",
  electrolytes: "इलेक्ट्रोलाइट",
  bone: "हड्डी और खनिज",
  urate: "यूरिक एसिड",
  hormones: "हॉर्मोन",
  urine: "पेशाब",
  vitals: "वाइटल्स",
  studies: "स्कैन और ECG",
  other: "अन्य",
};

/** Returns the display label of a marker category in a locale. */
export function categoryLabel(key: Category, locale: TextLocale): string {
  if (locale === "hi") return hindiCategoryLabels[key];
  return categories.find((category) => category.key === key)?.label ?? key;
}

function hindiUnchecked(count?: string) {
  return count ? ` हम ${count} मार्कर नहीं जाँच सके।` : "";
}

const hindiDoctorAdvice = "बाकी वैल्यू में से जो भी अपनी कैलिब्रेटेड रेंज से बाहर है, उसके बारे में अपने डॉक्टर से पूछें।";

const hindiVerdicts: [RegExp, (...parts: string[]) => string][] = [
  [/^Markers that we could not check: (\d+)\.$/, (count) => hindiUnchecked(count).trim()],
  [
    /^Ask your doctor about each other value outside its calibrated range\.$/,
    () => hindiDoctorAdvice,
  ],
  [
    /^We could not check any marker on this report against a calibrated range\.( Ask your doctor about each other value outside its calibrated range\.)?$/,
    (advice) =>
      "हम इस रिपोर्ट का कोई मार्कर कैलिब्रेटेड रेंज से नहीं जाँच सके।" +
      (advice ? ` ${hindiDoctorAdvice}` : ""),
  ],
  [
    /^All (\d+) markers sit in your calibrated ranges\. Nothing needs to move first\.$/,
    (count) => `सभी ${count} मार्कर आपकी कैलिब्रेटेड रेंज में हैं। किसी मार्कर पर पहले काम करने की ज़रूरत नहीं है।`,
  ],
  [
    /^(\d+) of (\d+) markers sit in your calibrated ranges\. Ask your doctor about each other value outside its calibrated range\.(?: Markers that we could not check: (\d+)\.)?$/,
    (optimal, checked, unknown) =>
      `${checked} में से ${optimal} मार्कर आपकी कैलिब्रेटेड रेंज में हैं। ${hindiDoctorAdvice}${hindiUnchecked(unknown)}`,
  ],
  [
    /^(\d+) of (\d+) markers sit in your calibrated ranges\. (.+) is the one to move first\.( Ask your doctor about each other value outside its calibrated range\.)?(?: Markers that we could not check: (\d+)\.)?$/,
    (optimal, scored, name, advice, unknown) =>
      `${scored} में से ${optimal} मार्कर आपकी कैलिब्रेटेड रेंज में हैं। सबसे पहले ${name} पर काम करें।${advice ? " " + hindiDoctorAdvice : ""}${hindiUnchecked(unknown)}`,
  ],
  [
    /^(\d+) of (\d+) markers sit in your calibrated ranges\.(?: Markers that we could not check: (\d+)\.)?$/,
    (optimal, checked, unknown) =>
      `${checked} में से ${optimal} मार्कर आपकी कैलिब्रेटेड रेंज में हैं।${hindiUnchecked(unknown)}`,
  ],
  [
    /^Markers in your calibrated ranges: (\d+) of (\d+)\. Ask your doctor to read the full report\.(?: Markers that we could not check: (\d+)\.)?$/,
    (optimal, checked, unknown) =>
      `${checked} में से ${optimal} मार्कर आपकी कैलिब्रेटेड रेंज में हैं। अपने डॉक्टर से पूरी रिपोर्ट पढ़ने को कहें।${hindiUnchecked(unknown)}`,
  ],
];

/**
 * Returns a stored verdict in a locale, or the stored text when no template matches.
 *
 * @remarks
 * The verdict is stored as English text at read time, so the Hindi form is rebuilt from the same counts and name.
 * Rebuilding from the stored text keeps both languages on the numbers the engine wrote.
 */
export function localizeVerdict(verdict: string, locale: TextLocale): string {
  if (locale !== "hi") return verdict;
  const sentences = hindiSentences(verdict);
  const urgent = sentences.filter((sentence) => urgentRepeatWarning.test(sentence));
  if (urgent.length) {
    const base = sentences.filter((sentence) => !urgentRepeatWarning.test(sentence)).join(" ");
    return [
      localizeVerdict(base, locale),
      ...urgent.map((sentence) =>
        sentence.replace(urgentRepeatWarning, "$1 के बारे में आज ही डॉक्टर से मिलें।"),
      ),
    ]
      .filter(Boolean)
      .join(" ");
  }
  const partial = sentences.indexOf(partialCheckWarning);
  if (partial >= 0) {
    return [
      localizeVerdict(sentences.slice(0, partial).join(" "), locale),
      "हम इस रिपोर्ट का हर मान नहीं जाँच सके।",
      localizeVerdict(sentences.slice(partial + 1).join(" "), locale),
    ]
      .filter(Boolean)
      .join(" ");
  }
  const last = sentences.at(-1) ?? "";
  if (last === "Ask your doctor to read the full report." && noMarkersChecked(verdict)) {
    const base = sentences.slice(0, -1).join(" ");
    return `${localizeVerdict(base, locale)} अपने डॉक्टर से पूरी रिपोर्ट पढ़ने को कहें।`;
  }
  const pages = studyPageWarning.exec(last)?.[1];
  const ranges = unreadableRangeWarning.exec(last)?.[1];
  if (pages || ranges) {
    const base = sentences.slice(0, -1).join(" ");
    const warning = pages
      ? `हम रिपोर्ट ${pages === "1" ? "का" : "के"} ${pages} पेज नहीं जाँच सके।`
      : `हम लैब की ${ranges} रेंज नहीं पढ़ सके।`;
    return base ? `${localizeVerdict(base, locale)} ${warning}` : warning;
  }
  for (const [pattern, write] of hindiVerdicts) {
    const match = pattern.exec(verdict);
    if (match) return write(...match.slice(1));
  }
  return verdict;
}

export function noMarkersChecked(verdict: string | null | undefined) {
  return (
    verdict?.includes("We could not check any marker on this report against a calibrated range.") ??
    false
  );
}

export function reportVerdict(
  text: string,
  findings: { kind: FindingKind; severity: FindingSeverity }[],
  locale: TextLocale,
  unchecked = noMarkersChecked(text),
) {
  const translated = localizeVerdict(text, locale);
  const visible = findings.some(
    ({ kind, severity }) =>
      (kind === "risk" || kind === "study" || kind === "change") && severity !== "optimal",
  );
  if (!text.includes(doctorAdvice)) return translated;
  if (locale === "hi" && translated.includes(hindiDoctorAdvice)) {
    const other = unchecked ? "अन्य " : "";
    const warning = `कम से कम एक ${other}वैल्यू अपनी कैलिब्रेटेड रेंज से बाहर है। अपने डॉक्टर से पूरी रिपोर्ट पढ़ने को कहें।`;
    const advice = `नतीजों में दी गई जो ${other}वैल्यू अपनी कैलिब्रेटेड रेंज से बाहर हैं, उनके बारे में अपने डॉक्टर से पूछें।`;
    return translated.replace(hindiDoctorAdvice, visible ? `${advice} ${warning}` : warning);
  }
  const other = unchecked ? "other " : "";
  const warning = `At least one ${other}value is outside its calibrated range. Ask your doctor to read the full report.`;
  const advice = `Ask your doctor about the ${other}values in the findings that are outside their calibrated ranges.`;
  return translated.replace(doctorAdvice, visible ? `${advice} ${warning}` : warning);
}

const hindiFollowUps: Record<FollowUpKind, (marker: Marker) => FollowUpText> = {
  supplement: (marker) => {
    const text = markerText(marker, "hi");
    return {
      title: `कम ${marker.name} के लिए सप्लीमेंट के बारे में डॉक्टर से पूछें`,
      why: `आपका ${marker.name} आपकी कैलिब्रेटेड रेंज से कम है। ${text.whyItMatters}`,
      next: "डॉक्टर से पूछें कि क्या सप्लीमेंट आपके लिए ठीक है। 8 से 12 हफ़्ते में दोबारा टेस्ट करें।",
    };
  },
  retest: (marker) => {
    const text = markerText(marker, "hi");
    return {
      title: `8 से 12 हफ़्ते में ${marker.name} का दोबारा टेस्ट करें`,
      why: `आपका ${marker.name} आपकी कैलिब्रेटेड रेंज से काफ़ी बाहर है। ${text.whyItMatters}`,
      next: "8 से 12 हफ़्ते में दोबारा टेस्ट बुक करें। दोनों रिपोर्ट अपने डॉक्टर को दिखाएँ।",
    };
  },
  measure: (marker) => {
    const text = markerText(marker, "hi");
    return {
      title: `${marker.name} का टेस्ट कराएँ`,
      why: `${marker.name} इस रिपोर्ट में नहीं है। ${text.whyItMatters}`,
      next: `अपने अगले ब्लड टेस्ट में ${marker.name} का टेस्ट माँगें।`,
    };
  },
};

type FollowUpSource = FollowUpText | Omit<FollowUpText, "next">;

/**
 * Omit next to use only current instructions, including for hand-written text rules.
 *
 * @remarks
 * Older English templates included catalog prose that can name medicines.
 * A text rule's title can change, so a missing title match alone cannot identify a template.
 */
export function localizeFollowUp<T extends { kind: FollowUpKind; markerKey: string | null }>(
  followUp: T & FollowUpSource,
  locale: TextLocale,
): T & FollowUpText {
  const marker = followUp.markerKey ? catalogWithStudiesByKey.get(followUp.markerKey) : undefined;
  const fallback =
    locale === "hi"
      ? "अपने डॉक्टर से पूरी रिपोर्ट पढ़ने को कहें।"
      : "Ask your doctor to read the full report.";
  if (!marker) return { ...followUp, next: fallback };
  const rules = markerText(marker, "en").textRuleFollowUps ?? [];
  const { title, next } = followUpTemplates[followUp.kind](marker);
  const isTemplate = rules.length === 0 || followUp.title === title;
  let rule = rules.findIndex((item) => item.title === followUp.title);
  if (rule < 0 && !isTemplate && !("next" in followUp) && followUp.kind === "retest") {
    rule = rules.findIndex((item) => item.why === followUp.why);
  }
  if (locale === "hi") {
    const hindi = markerText(marker, "hi").textRuleFollowUps?.[rule];
    if (hindi) return { ...followUp, ...hindi };
    if (isTemplate) return { ...followUp, ...hindiFollowUps[followUp.kind](marker) };
  }
  if ("next" in followUp && (!isTemplate || followUp.next === next)) return followUp;
  return { ...followUp, next: isTemplate ? next : (rules[rule]?.next ?? fallback) };
}

const hindiStudyKinds: Record<string, string> = {
  "X-ray": "X-ray",
  ultrasound: "अल्ट्रासाउंड",
  "CT scan": "CT स्कैन",
  "MRI scan": "MRI स्कैन",
  ECG: "ECG",
  pathology: "पैथोलॉजी",
  test: "टेस्ट",
};

/** Match engine templates only so other report text stays as printed. */
export function localizeAlertText(sentence: string, locale: TextLocale): string {
  if (locale !== "hi") return sentence;
  const body =
    /^Your (.+) report prints this line\. Ask your doctor about this line of the report\.$/.exec(
      sentence,
    );
  if (body?.[1] && Object.hasOwn(hindiStudyKinds, body[1])) {
    return `आपकी ${hindiStudyKinds[body[1]]} रिपोर्ट में यह लाइन छपी है। इस लाइन के बारे में अपने डॉक्टर से पूछें।`;
  }
  const title = /^Your ([A-Za-z -]+) report says: "(.+)"$/s.exec(sentence);
  if (title?.[1] && Object.hasOwn(hindiStudyKinds, title[1])) {
    return `आपकी ${hindiStudyKinds[title[1]]} रिपोर्ट में लिखा है: "${title[2]}"`;
  }
  const question = /^My ([A-Za-z -]+) report says: "(.+)" What does this line mean for me\?$/s.exec(
    sentence,
  );
  if (question?.[1] && Object.hasOwn(hindiStudyKinds, question[1])) {
    return `मेरी ${hindiStudyKinds[question[1]]} रिपोर्ट में लिखा है: "${question[2]}" मेरे लिए इस लाइन का क्या मतलब है?`;
  }
  if (!sentence.startsWith(alertHeadlineStart) || !/ reports?\.$/.test(sentence)) return sentence;
  const names = sentence
    .slice(alertHeadlineStart.length)
    .replace(/ reports?\.$/, "")
    .split(" and ")
    .map((name) => hindiStudyKinds[name] ?? name);
  return `अपनी ${names.join(" और ")} रिपोर्ट की एक लाइन के बारे में डॉक्टर से पूछें।`;
}

const hindiQuestions = new Map([
  [bloodSugarText("en").description, bloodSugarText("hi").description],
  [bloodSugarText("en").askDoctor[0]!, bloodSugarText("hi").askDoctor[0]!],
  [resultQuestion.en, resultQuestion.hi],
  ["What should I ask my doctor?", "मैं अपने डॉक्टर से क्या पूछूँ?"],
  [
    "Could my high homocysteine come from low vitamin B12?",
    "क्या कम vitamin B12 की वजह से मेरा homocysteine ज़्यादा हो सकता है?",
  ],
  [
    "Should I have a methylmalonic acid test to check my B12 status?",
    "क्या मुझे B12 की जाँच के लिए methylmalonic acid टेस्ट कराना चाहिए?",
  ],
  ["What could cause my low iron stores?", "मेरे शरीर में आयरन कम होने की क्या वजह हो सकती है?"],
  [
    "Do I need tests to look for a source of blood loss?",
    "क्या मुझे रक्तस्राव का स्रोत जानने के लिए टेस्ट कराने चाहिए?",
  ],
  [
    "What could cause the inflammation in my blood tests?",
    "मेरे ब्लड टेस्ट में सूजन के संकेत की क्या वजह हो सकती है?",
  ],
  [
    "Could inflammation explain my low haemoglobin?",
    "क्या सूजन की वजह से मेरा haemoglobin कम हो सकता है?",
  ],
  [
    "My TSH is high but my free T4 is in range. Should we retest in 8 to 12 weeks?",
    "मेरा TSH ज़्यादा है लेकिन मेरा free T4 रेंज में है। क्या हमें 8 से 12 हफ़्ते में दोबारा टेस्ट करना चाहिए?",
  ],
  [
    "My TSH is high. Should we retest in 8 to 12 weeks?",
    "मेरा TSH ज़्यादा है। क्या हमें 8 से 12 हफ़्ते में दोबारा टेस्ट करना चाहिए?",
  ],
  ["Should I have an anti-TPO antibody test?", "क्या मुझे anti-TPO एंटीबॉडी टेस्ट कराना चाहिए?"],
  [
    "Could my TSH and free T4 values point to an underactive thyroid?",
    "क्या मेरा TSH और free T4 थायरॉइड की कम सक्रियता का संकेत दे सकते हैं?",
  ],
  ["What should we do next about my thyroid?", "थायरॉइड के लिए अब हमें क्या करना चाहिए?"],
  [
    "Could my TSH and thyroid hormone values point to an overactive thyroid?",
    "क्या मेरे TSH और थायरॉइड हॉर्मोन की वैल्यू थायरॉइड की ज़्यादा सक्रियता का संकेत दे सकती हैं?",
  ],
  [
    "Which tests can find the cause of my thyroid values?",
    "कौन से टेस्ट मेरी थायरॉइड वैल्यू की वजह बता सकते हैं?",
  ],
  [
    "Should we check my waist size and blood pressure for metabolic syndrome?",
    "क्या हमें मेटाबॉलिक सिंड्रोम के लिए मेरी कमर का नाप और blood pressure जाँचना चाहिए?",
  ],
  [
    "How often should I retest my lipids and HbA1c?",
    "क्या आप बता सकते हैं कि मुझे lipids और HbA1c का दोबारा टेस्ट कितनी बार कराना चाहिए?",
  ],
  ["Do my values suggest insulin resistance?", "क्या मेरी वैल्यू इंसुलिन रेज़िस्टेंस का संकेत देती हैं?"],
  [
    "Should I have a fasting insulin test with my next HbA1c?",
    "क्या मुझे अगले HbA1c टेस्ट के साथ fasting insulin टेस्ट कराना चाहिए?",
  ],
  [
    "My blood sugar is in the prediabetes range. How often should I retest it?",
    "मेरी blood sugar प्रीडायबिटीज़ की रेंज में है। क्या आप बता सकते हैं कि मुझे दोबारा टेस्ट कितनी बार कराना चाहिए?",
  ],
  ["Could my liver values point to a fatty liver?", "क्या मेरी लिवर वैल्यू फ़ैटी लिवर का संकेत दे सकती हैं?"],
  ["Should I have a liver ultrasound?", "क्या मुझे लिवर का अल्ट्रासाउंड कराना चाहिए?"],
  [
    "Should we retest my eGFR and urine albumin in 3 months?",
    "क्या हमें 3 महीने में eGFR और urine albumin का दोबारा टेस्ट करना चाहिए?",
  ],
  ["What could cause albumin in my urine?", "मेरे पेशाब में albumin की क्या वजह हो सकती है?"],
  [
    "Do my bone markers show an effect of low vitamin D?",
    "क्या मेरी हड्डियों के मार्कर पर कम vitamin D का असर दिखता है?",
  ],
  [
    "When should I retest vitamin D and calcium?",
    "मुझे vitamin D और calcium का दोबारा टेस्ट कब कराना चाहिए?",
  ],
  [
    "Could low fluid intake explain my high haematocrit and urea?",
    "क्या कम तरल पदार्थ लेने से मेरा haematocrit और urea बढ़ सकते हैं?",
  ],
  ["When should I retest CRP and ESR?", "मुझे CRP और ESR का दोबारा टेस्ट कब कराना चाहिए?"],
  [
    "My uric acid is high. What is my risk of gout?",
    "मेरा uric acid ज़्यादा है। मुझे गाउट का कितना जोखिम है?",
  ],
  [
    "My scan report mentions a fatty liver. What does it say, and do I need more tests?",
    "मेरी स्कैन रिपोर्ट में फ़ैटी लिवर का ज़िक्र है। रिपोर्ट में क्या लिखा है? क्या मुझे और टेस्ट कराने चाहिए?",
  ],
  [
    "My scan report mentions a kidney stone. What does it say, and do I need more tests?",
    "मेरी स्कैन रिपोर्ट में किडनी की पथरी का ज़िक्र है। रिपोर्ट में क्या लिखा है? क्या मुझे और टेस्ट कराने चाहिए?",
  ],
]);

const hindiScanFindings = new Map([
  ["fatty_liver_on_scan", "स्कैन रिपोर्ट में फ़ैटी लिवर का ज़िक्र है"],
  ["kidney_stone_on_scan", "स्कैन रिपोर्ट में किडनी की पथरी का ज़िक्र है"],
]);

export function localizeSharedText(text: string): string {
  if (!text) return text;
  const fallback = "इस रिपोर्ट में यह नतीजा है। इस नतीजे के बारे में अपने डॉक्टर से पूछें।";
  if (text === openFindingFallback) return fallback;
  const hasNote = text.endsWith(` ${methodNote}`);
  const body = hasNote ? text.slice(0, -methodNote.length - 1) : text;
  const worse = /^(.+) got worse\. Ask your doctor what could explain this change\.$/.exec(body);
  if (worse) {
    const message = `${worse[1]} का नतीजा पहले से ज़्यादा खराब है। अपने डॉक्टर से पूछें कि इस बदलाव की वजह क्या हो सकती है।`;
    return hasNote
      ? `${message} अलग-अलग लैब ने ये वैल्यू मापी हैं। जाँच का तरीका अलग हो सकता है। ध्यान से तुलना करें।`
      : message;
  }
  const question = hindiQuestions.get(text);
  if (question) return question;
  for (const link of links) {
    const title = hindiScanFindings.get(link.key);
    if (!title) continue;
    if (text === link.name) return title;
    if (text === `${openFindingFallback} ${link.description}`) {
      return `${fallback} ${title}। पूरी जानकारी के लिए स्कैन रिपोर्ट पढ़ें।`;
    }
  }
  const alert = localizeAlertText(text, "hi");
  if (alert !== text) return alert;
  const reading = /^(.+?) is (-?\d+(?:\.\d+)?) (.+)\.$/.exec(text);
  if (reading) {
    const [, name, value, unit] = reading;
    for (const entry of catalogWithStudiesByKey.values()) {
      if (entry.name === name && (entry.unit === unit || isPrintedSpelling(entry, unit))) {
        return `${name} का नतीजा ${value} ${unit} है।`;
      }
    }
  }
  const watch = /^(.+) needs attention$/s.exec(text);
  if (watch) return `${watch[1]} पर ध्यान दें`;
  const status = /^(.+) has (risk|watch) status$/s.exec(text);
  if (status) {
    const pattern = patterns.find((entry) => entry.name === status[1]);
    const name = pattern ? patternText(pattern, "hi").name : status[1];
    return status[2] === "risk" ? `${name} जोखिम की श्रेणी में है` : `${name} पर ध्यान दें`;
  }
  const good = /^(\d+) core markers are optimal$/.exec(text);
  if (good) return `${good[1]} मुख्य मार्कर ऑप्टिमल रेंज में हैं`;
  const risk = /^My (.+?) is (.+)\. Should we retest or investigate\?$/s.exec(text);
  if (risk) {
    return `मेरे ${risk[1]} का नतीजा ${risk[2]} है। क्या हमें दोबारा टेस्ट या और जाँच करनी चाहिए?`;
  }
  return text;
}
