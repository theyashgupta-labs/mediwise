import { patterns as catalogPatterns } from "../patterns/catalog.js";
import type { MarkerStatus, Pattern, PatternMatch } from "../types.js";
import { lifestyle } from "./advice.js";
import { hindiLifestyleText, hindiMarkerText, hindiPatternText } from "./hi/index.js";
import { catalogWithStudiesByKey } from "./index.js";
import type { Lifestyle, Marker } from "./schema.js";

export const textLocales = ["en", "hi"] as const;
export type TextLocale = (typeof textLocales)[number];

export type FollowUpText = { title: string; why: string; next: string };

export type MarkerText = Pick<
  Marker,
  "description" | "whatItIs" | "whyItMatters" | "whatMovesIt" | "southAsianNote"
> & { textRuleFollowUps?: FollowUpText[] };

/**
 * Returns the copy of a catalog entry in a locale, or the English copy when the locale has none.
 *
 * @remarks
 * English returns the entry's own fields, so the English path reads exactly the strings it read before Hindi existed.
 */
export function markerText(entry: Marker, locale: TextLocale): MarkerText {
  const hindi = locale === "hi" ? hindiMarkerText[entry.key] : undefined;
  if (hindi) return hindi;
  const { description, whatItIs, whyItMatters, whatMovesIt, southAsianNote } = entry;
  return {
    description,
    whatItIs,
    whyItMatters,
    whatMovesIt,
    southAsianNote,
    textRuleFollowUps: entry.textRules?.flatMap(({ followUp }) => (followUp ? [followUp] : [])),
  };
}

export type LifestyleText = Pick<Lifestyle, "habits" | "raises" | "lowers">;

/** Returns the lifestyle lines of a marker in a locale, or the English lines when Hindi has none. */
export function lifestyleText(markerKey: string, locale: TextLocale): LifestyleText | undefined {
  const entry = lifestyle[markerKey];
  if (!entry) return undefined;
  const { habits, raises, lowers } = entry;
  return (
    (locale === "hi" ? hindiLifestyleText[markerKey] : undefined) ?? { habits, raises, lowers }
  );
}

export type PatternText = Pick<Pattern, "name" | "description" | "whatItSuggests" | "whatToDo">;

const ferritinWarning = {
  en: "MediWise could not check ferritin.",
  hi: "MediWise Ferritin की जाँच नहीं कर सका।",
};

const clearedFerritinDescription = {
  en: `Low haemoglobin with high CRP. ${ferritinWarning.en}`,
  hi: `कम हीमोग्लोबिन और ज़्यादा CRP। ${ferritinWarning.hi}`,
};

const uncheckedFerritin = {
  en: {
    description: `Haemoglobin is low and CRP is high. ${ferritinWarning.en}`,
    whatItSuggests: `Inflammation may stop your body from using its iron stores. ${ferritinWarning.en}`,
  },
  hi: {
    description: `हीमोग्लोबिन कम है और CRP ज़्यादा है। ${ferritinWarning.hi}`,
    whatItSuggests: `सूजन आपके शरीर को आयरन का भंडार इस्तेमाल करने से रोक सकती है। ${ferritinWarning.hi}`,
  },
};

export function withFerritinWarning<T extends PatternMatch>(match: T): T {
  if (match.key !== "anaemia_of_inflammation") return match;
  return { ...match, ...patternText(match, "en", [], false, true) };
}

const freeT4Warning = {
  en: "MediWise could not check free T4.",
  hi: "MediWise free T4 की जाँच नहीं कर सका।",
};

const uncheckedT4 = {
  en: {
    description: `TSH is above the range. ${freeT4Warning.en}`,
    whatItSuggests: `Your thyroid may need extra signal from TSH to make enough hormone. ${freeT4Warning.en}`,
  },
  hi: {
    description: `TSH रेंज से ऊपर है। ${freeT4Warning.hi}`,
    whatItSuggests: `आपके थायरॉइड को पर्याप्त हॉर्मोन बनाने के लिए TSH से ज़्यादा संकेत की ज़रूरत हो सकती है। ${freeT4Warning.hi}`,
  },
};

export function freeT4Question(question: string) {
  const original = "My TSH is high but my free T4 is in range. Should we retest in 8 to 12 weeks?";
  return question === original ? "My TSH is high. Should we retest in 8 to 12 weeks?" : question;
}

export function withFreeT4Warning<T extends PatternMatch>(match: T): T {
  if (match.key !== "subclinical_hypothyroidism") return match;
  return { ...match, ...patternText(match, "en", [], true) };
}

export const bloodSugarKeys: readonly string[] = ["hba1c", "glucose_fasting"];

type StatusRows = readonly { markerKey: string | null; status: MarkerStatus | null }[];

function riskKeys(rows: StatusRows) {
  return bloodSugarKeys.filter((key) =>
    rows.some(({ markerKey, status }) => key === markerKey && status === "risk"),
  );
}

const doctorAdvice = {
  en: "Ask your doctor about this result.",
  hi: "इस नतीजे के बारे में अपने डॉक्टर से पूछें।",
};
export const resultQuestion = {
  en: "What should I do about this result?",
  hi: "इस नतीजे के बारे में मुझे क्या करना चाहिए?",
};

export function bloodSugarText(locale: TextLocale) {
  const description =
    locale === "hi"
      ? "HbA1c या फ़ास्टिंग ग्लूकोज़ जोखिम की स्थिति में है।"
      : "HbA1c or fasting glucose is at risk status.";
  const question =
    locale === "hi"
      ? "ब्लड शुगर की एक वैल्यू जोखिम की स्थिति में है।"
      : "A blood sugar value is at risk status.";
  return {
    name: locale === "hi" ? "ब्लड शुगर" : "Blood sugar",
    description,
    whatItSuggests:
      locale === "hi"
        ? "यह नतीजा उस रेंज से बाहर है जिसके बारे में यह पैटर्न बताता है।"
        : "This result is outside the range that this pattern describes.",
    whatToDo: doctorAdvice[locale],
    askDoctor: [`${question} ${resultQuestion[locale]}`],
  };
}

const prediabetes = /\b(?:pre[- ]?diabet(?:es|ic)|below the diabetes range)\b/i;
const previousQuestion = `${bloodSugarText("en").description} ${resultQuestion.en}`;

/** A repeat may appear only in the doctor question when the first reading stays in the report. */
function hasBloodSugarRisk(
  pattern: Pick<PatternMatch, "key" | "severity"> & { askDoctor?: string[] },
) {
  return (
    pattern.key === "prediabetes" &&
    (pattern.severity === "risk" ||
      pattern.askDoctor?.includes(previousQuestion) ||
      (pattern.askDoctor?.includes(bloodSugarText("en").askDoctor[0]!) ?? false))
  );
}

export function bloodSugarCopy(rows: StatusRows, patterns: PatternMatch[] = []) {
  const keys = riskKeys(rows);
  const repeat = patterns.find(hasBloodSugarRisk);
  if (!keys.length && repeat) keys.push(repeat.key);
  const { description, askDoctor } = bloodSugarText("en");
  const stale = (text: string) => keys.length > 0 && prediabetes.test(text);
  const replace = (text: string) => {
    if (text === previousQuestion) return askDoctor[0]!;
    if (!stale(text)) return text;
    if (text.trim().endsWith("?")) return askDoctor[0]!;
    return text
      .split(/(?<=[.!?])\s+/)
      .map((sentence) => (prediabetes.test(sentence) ? description : sentence))
      .join(" ");
  };
  const sentence = (item: { text: string; markerKeys: string[] }) => {
    if (!stale(item.text)) return [item];
    const items = [{ text: description, markerKeys: keys }];
    for (const key of new Set(item.markerKeys)) {
      if (keys.includes(key) || key === "prediabetes") continue;
      const pattern = catalogPatterns.find((entry) => entry.key === key);
      if (pattern) {
        items.push({ text: `${pattern.name} has ${pattern.severity} status`, markerKeys: [key] });
        continue;
      }
      const entry = catalogWithStudiesByKey.get(key);
      if (!entry) continue;
      const status = (["risk", "watch"] as const).find((band) =>
        rows.some((row) => row.markerKey === key && row.status === band),
      );
      if (status) items.push({ text: `${entry.name} has ${status} status`, markerKeys: [key] });
    }
    return items;
  };
  return { replace, sentence };
}

export function reportPattern(
  pattern: PatternMatch,
  rows: StatusRows,
  locale: TextLocale = "en",
  withheld = false,
  withheldFerritin = false,
): PatternMatch {
  const source = hasBloodSugarRisk(pattern) ? { ...pattern, bloodSugarRisk: true } : pattern;
  return { ...pattern, ...patternText(source, locale, rows, withheld, withheldFerritin) };
}

/** Returns the copy of a pattern in a locale, or the English copy when the locale has none. */
export function patternText(
  pattern: PatternText & {
    key: string;
    bloodSugarRisk?: boolean;
    crossedRange?: boolean;
    askDoctor?: string[];
  },
  locale: TextLocale,
  rows: StatusRows = [],
  withheld = false,
  withheldFerritin = false,
): PatternText & { askDoctor?: string[]; severity?: "risk" } {
  if (pattern.key === "prediabetes" && (pattern.bloodSugarRisk || riskKeys(rows).length)) {
    return { ...bloodSugarText(locale), severity: "risk" };
  }
  const hindi = locale === "hi" ? hindiPatternText[pattern.key] : undefined;
  const uncheckedFreeT4 =
    pattern.key === "subclinical_hypothyroidism" &&
    (withheld ||
      pattern.description?.includes(freeT4Warning.en) ||
      pattern.description?.includes(freeT4Warning.hi));
  const ferritin =
    pattern.key === "anaemia_of_inflammation" &&
    (withheldFerritin ||
      pattern.description?.includes(ferritinWarning.en) ||
      pattern.description?.includes(ferritinWarning.hi));
  const { name, description, whatItSuggests, whatToDo } = hindi ?? pattern;
  if (pattern.crossedRange) {
    const warning = uncheckedFreeT4
      ? freeT4Warning[locale]
      : ferritin
        ? ferritinWarning[locale]
        : "";
    const crossing =
      locale === "hi"
        ? "इस पैटर्न में एक वैल्यू रेंज की दूसरी ओर चली गई।"
        : "A value in this pattern moved to the other side of the range.";
    return {
      name,
      description: warning ? `${crossing} ${warning}` : crossing,
      whatItSuggests: warning,
      whatToDo: doctorAdvice[locale],
      askDoctor: [resultQuestion[locale]],
    };
  }
  if (ferritin) {
    const copy = uncheckedFerritin[locale];
    return {
      name,
      description:
        "change" in pattern && pattern.change === "cleared"
          ? clearedFerritinDescription[locale]
          : copy.description,
      whatItSuggests: copy.whatItSuggests,
      whatToDo,
    };
  }
  if (uncheckedFreeT4) {
    return {
      name,
      whatToDo,
      ...uncheckedT4[locale],
      ...(pattern.askDoctor && { askDoctor: pattern.askDoctor.map(freeT4Question) }),
    };
  }
  return { name, description, whatItSuggests, whatToDo };
}

/** Splits Hindi or English text into sentences on a full stop, a danda, a question mark or an exclamation mark. */
export function hindiSentences(text: string): string[] {
  return text
    .split(/(?<=[.।?!])\s+/)
    .map((part) => part.trim())
    .filter(Boolean);
}

/**
 * Counts the words of a Hindi sentence that contain Devanagari.
 *
 * @remarks
 * Printed names (HbA1c, LDL) and numbers stay in Latin script, so they do not count toward the 20-word limit.
 */
export function devanagariWordCount(sentence: string): number {
  return sentence.split(/\s+/).filter((word) => /\p{Script=Devanagari}/u.test(word)).length;
}

const hedgeEn = /\b(may|might|can|could|often|usually|likely|possible)\b/i;
const hedgeHi = /सक(?:त|े|ी|ा)|संभव|शायद|अक्सर|आम तौर|आमतौर|ज़्यादातर|ज्यादातर|कभी-कभी|संकेत|लगभग/;

/**
 * Lists every way a Hindi text breaks the Hindi copy rules, measured against its English source.
 *
 * @remarks
 * The hedge check works on the whole text: an English hedge word needs a Hindi hedge word somewhere in the translation.
 * Each Latin-script printed name of the source must appear unchanged, so a lab noun is never translated.
 */
export function hindiCopyProblems(hindi: string, english: string, printedNames: string[] = []) {
  const problems: string[] = [];
  if (!/\p{Script=Devanagari}/u.test(hindi)) problems.push("has no Devanagari");
  if (/[०-९]/.test(hindi)) problems.push("uses Devanagari digits");
  if (hindi.includes(";")) problems.push("has a semicolon");
  for (const sentence of hindiSentences(hindi)) {
    const words = devanagariWordCount(sentence);
    if (words > 20) problems.push(`has a sentence of ${words} Hindi words: ${sentence}`);
  }
  if (hedgeEn.test(english) && !hedgeHi.test(hindi)) problems.push("drops a hedge");
  const acronyms = english.match(/\b[A-Za-z]*[A-Z][a-z]*[A-Z0-9][A-Za-z0-9]*\b/g) ?? [];
  for (const name of new Set(acronyms)) {
    if (!hindi.includes(name)) problems.push(`drops "${name}"`);
  }
  for (const name of printedNames) {
    const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const has = (text: string) => new RegExp(`(?<![A-Za-z])${escaped}(?![A-Za-z])`, "i").test(text);
    if (has(english) && !has(hindi)) problems.push(`drops "${name}"`);
  }
  const numbers = (text: string) => (text.match(/\d+(?:\.\d+)?/g) ?? []).toSorted();
  if (numbers(hindi).join(" ") !== numbers(english).join(" ")) {
    problems.push(`changes the numbers ${numbers(english).join(" ")}`);
  }
  return problems;
}
