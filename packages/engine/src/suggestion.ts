import { catalogWithStudiesByKey } from "./catalog/index.js";
import type { TextLocale } from "./catalog/text.js";
import { isReversedRange } from "./normalise.js";
import { storedDeviation } from "./status.js";
import type { MarkerStatus, TrendDirection } from "./types.js";

export const doctorLine: Record<TextLocale, string> = {
  en: "Ask your doctor before you act on this.",
  hi: "इस पर कुछ भी करने से पहले अपने डॉक्टर से पूछें।",
};

const supplementPrecaution: Record<TextLocale, string> = {
  en: "Do not start a supplement on your own.",
  hi: "अपने आप सप्लीमेंट शुरू न करें।",
};

export type TrendSuggestionInput = {
  markerKey: string;
  value: number;
  status: MarkerStatus;
  direction: TrendDirection;
  optimalLow: number | null;
  optimalHigh: number | null;
  disputedValue?: boolean;
};

type Rule =
  | "measure"
  | "supplement"
  | "retest"
  | "retestChange"
  | "measureChange"
  | "measureCheckup"
  | "closer"
  | "keep";

const measureCheckup = {
  en: (name: string) => `Measure ${name} again at your next checkup.`,
  hi: (name: string) => `अगले चेकअप में ${name} का टेस्ट फिर से कराएँ।`,
};

const copy: Record<TextLocale, Record<Rule, (name: string, weeks: string) => string>> = {
  en: {
    measure: (name) => `Measure ${name} again at your next blood test.`,
    supplement: (name) => `Ask if a supplement for low ${name} suits you.`,
    retest: (name, weeks) => `Retest ${name} in ${weeks}.`,
    retestChange: (name, weeks) => `Retest ${name} in ${weeks} to see if this change continues.`,
    measureChange: (name) =>
      `Measure ${name} again at your next checkup to see if this change continues.`,
    closer: (name, weeks) => `${name} moves toward your optimal range. Retest it in ${weeks}.`,
    measureCheckup: measureCheckup.en,
    keep: (name) => `Keep your current habits. ${measureCheckup.en(name)}`,
  },
  hi: {
    measure: (name) => `अपने अगले ब्लड टेस्ट में ${name} का टेस्ट फिर से कराएँ।`,
    supplement: (name) => `पूछें कि क्या कम ${name} के लिए सप्लीमेंट आपके लिए ठीक है।`,
    retest: (name, weeks) => `${weeks} में ${name} का दोबारा टेस्ट करें।`,
    retestChange: (name, weeks) =>
      `${weeks} में ${name} का दोबारा टेस्ट करें, ताकि पता चले कि यह बदलाव जारी है या नहीं।`,
    measureChange: (name) =>
      `अगले चेकअप में ${name} का टेस्ट फिर से कराएँ, ताकि पता चले कि यह बदलाव जारी है या नहीं।`,
    closer: (name, weeks) =>
      `${name} आपकी सबसे अच्छी रेंज की ओर बढ़ रहा है। ${weeks} में इसका दोबारा टेस्ट करें।`,
    measureCheckup: measureCheckup.hi,
    keep: (name) => `अपनी अभी की आदतें बनाए रखें। ${measureCheckup.hi(name)}`,
  },
};

const defaultWeeks: Record<TextLocale, string> = { en: "8 to 12 weeks", hi: "8 से 12 हफ़्ते" };

const kidneyUrineKeys = new Set(["urine_albumin", "urine_creatinine", "urine_acr"]);

function pickRule(
  { markerKey, value, status, direction, optimalLow, optimalHigh }: TrendSuggestionInput,
  entry: ReturnType<typeof catalogWithStudiesByKey.get>,
): Rule {
  if (status === "unknown") {
    const category = entry?.category;
    return category === "studies" ||
      category === "vitals" ||
      category === "urine" ||
      kidneyUrineKeys.has(markerKey)
      ? "measureCheckup"
      : "measure";
  }
  const row = { markerKey, status, calibratedLow: optimalLow, calibratedHigh: optimalHigh };
  const low = !isReversedRange(optimalLow, optimalHigh) && storedDeviation(row, value) < 0;
  if (status !== "optimal" && low && entry?.supplementable === true) return "supplement";
  if (status === "risk") return "retest";
  if (direction === "worsening") return status === "watch" ? "retestChange" : "measureChange";
  if (status === "watch") return direction === "improving" ? "closer" : "retest";
  return "keep";
}

function suggestionFor(
  input: TrendSuggestionInput,
  locale: TextLocale,
  rule: Rule,
  entry: ReturnType<typeof catalogWithStudiesByKey.get>,
) {
  const weeks = entry?.retest?.find(({ status }) => status === input.status)?.weeks;
  const weeksText =
    weeks === undefined
      ? defaultWeeks[locale]
      : locale === "hi"
        ? `${weeks} हफ़्ते`
        : `${weeks} weeks`;
  return `${copy[locale][rule](entry?.name ?? input.markerKey, weeksText)} ${doctorLine[locale]}`;
}

/**
 * Writes the one-line suggestion for a marker trend from its latest status, direction and catalog entry.
 *
 * @remarks
 * The text comes from fixed templates and the marker name only, never from catalog prose, because `whatMovesIt` names medicines.
 * A supplement needs a low value and the catalog `supplementable` flag, the same rule as the supplement follow-up.
 * The retest weeks are the catalog interval for the status when it has one, else 8 to 12 weeks like the retest follow-up.
 */
export function trendSuggestion(input: TrendSuggestionInput, locale: TextLocale = "en"): string {
  const entry = catalogWithStudiesByKey.get(input.markerKey);
  const rule = pickRule(input, entry);
  if (rule === "supplement" && input.disputedValue)
    return `${supplementPrecaution[locale]} ${doctorLine[locale]}`;
  return suggestionFor(input, locale, rule, entry);
}

const disagreementCopy = {
  earlier: { en: "The earlier readings do not agree.", hi: "पहले की रीडिंग अलग हैं।" },
  current: { en: "Readings from this day do not agree.", hi: "इस दिन की रीडिंग अलग हैं।" },
  later: { en: "The latest readings do not agree.", hi: "सबसे नई रीडिंग अलग हैं।" },
};

export function trendConflictSuggestion(
  input: TrendSuggestionInput,
  locale: TextLocale,
  latest: boolean | "later",
) {
  const day = latest === "later" ? latest : latest ? "current" : "earlier";
  const disagreement = disagreementCopy[day][locale];
  const followUp =
    locale === "hi"
      ? "अपने डॉक्टर से पूछें कि कौन सी रीडिंग मानें और दोबारा टेस्ट कब कराएँ।"
      : "Ask your doctor which reading to use and when to test again.";
  const conflict = `${disagreement} ${followUp}`;
  const entry = catalogWithStudiesByKey.get(input.markerKey);
  const rule = pickRule(input, entry);
  if (rule === "supplement" && (latest || input.disputedValue)) {
    return `${conflict} ${supplementPrecaution[locale]} ${doctorLine[locale]}`;
  }
  const followUpRule = rule === "closer" ? "retest" : rule === "keep" ? "measureCheckup" : rule;
  return `${conflict} ${suggestionFor(input, locale, followUpRule, entry)}`;
}
