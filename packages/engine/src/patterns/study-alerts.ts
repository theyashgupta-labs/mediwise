import type { Source } from "../catalog/index.js";
import { sources } from "../catalog/sources.js";
import { negation } from "./negation.js";
import { side, sites, siteText } from "./study-sites.js";

const {
  andreotti2020,
  bankier2024,
  eauUrolithiasis2024,
  joglar2023,
  kusumoto2019,
  nayar2015,
  rautaharju2009,
  roberts2023,
} = sources;

type AlertRule = { key: string; says: RegExp; minSizeMm?: number; sources: Source[] };

const cystThresholdMm = 30;

export const studyAlertRules: AlertRule[] = [
  { key: "mass", says: /(?<!body )\bmass(es)?\b/i, sources: [bankier2024, andreotti2020] },
  { key: "lesion", says: /\blesions?\b/i, sources: [bankier2024, nayar2015] },
  { key: "nodule", says: /\bnodul(e|es|ar)\b/i, sources: [bankier2024] },
  { key: "cyst", says: /\bcyst/i, minSizeMm: cystThresholdMm, sources: [andreotti2020] },
  { key: "calculus", says: /\bcalcul(us|i)\b|\b(gall)?stones?\b/i, sources: [eauUrolithiasis2024] },
  { key: "hydronephrosis", says: /\bhydronephros/i, sources: [eauUrolithiasis2024] },
  { key: "effusion", says: /\beffusion/i, sources: [roberts2023] },
  { key: "consolidation", says: /\bconsolidat/i, sources: [bankier2024] },
  { key: "cardiomegaly", says: /\bcardiomegaly\b/i, sources: [bankier2024] },
  {
    key: "st_change",
    says: /\bST[- ](segment[- ])?(elevation|depression)\b/i,
    sources: [rautaharju2009],
  },
  { key: "atrial_arrhythmia", says: /\b(fibrillation|flutter)\b/i, sources: [joglar2023] },
  {
    key: "heart_block",
    says: /\b(second|third|2nd|3rd)[- ]degree\b|\bcomplete heart block\b|\bmobitz\b/i,
    sources: [kusumoto2019],
  },
  { key: "atypical", says: /\batypi(a|cal)\b/i, sources: [nayar2015] },
  {
    key: "malignancy",
    says: /\bmalignan(cy|t)\b|\bcarcinoma\b|\bneoplas/i,
    sources: [nayar2015],
  },
  { key: "suspicious", says: /\bsuspicious\b/i, sources: [nayar2015] },
  {
    key: "not_separate",
    says: /\bcould not be (seen|separated|visuali[sz]ed) separate/i,
    sources: [andreotti2020],
  },
];

const region =
  "(?:(?:whole )?abdomen(?: and pelvis)?|pelvis|brain|breasts?|chest|neck|head|limbs?|knees?|hips?|shoulders?|ankles?|wrists?|elbows?|hands?|feet|foot|kub|whole body)";
const area = `(?:${side} )?${region}(?: scan)?`;
const studySubject = `(?:study|ecg|ekg|mammogram|${area}|(?:usg|ultrasound|ct|mri|x-ray)(?: scan)?(?: (?:of (?:the )?)?${area})?)`;
export const normalStudy = new RegExp(
  `^(?:(?:normal|unremarkable)(?: ${studySubject})?|${studySubject} is (?:normal|unremarkable|within normal limits)|within normal limits|no (?:significant )?abnormality(?: (?:is )?(?:detected|seen))?)\\.?$`,
);
const organ =
  "(?:adnexa|ovaries|ovary|uterus|kidneys?|liver|gall ?bladder|lungs?|thyroid|pancreas|urinary bladder|spleen|prostate|adrenals?|ureters?|heart|pleura|pericardium|mediastinum)";
const anatomy = `(?:${region}|${organ}|adnexal|ovarian|uterine|renal|ureteric|hepatic|splenic|pancreatic|pulmonary|pleural|pericardial|mediastinal|cardiac|pelvic|abdominal)`;
const namedOrgan = `(?:${side} )?(?:breasts?|brain|${organ})`;
export const normalOrgans = new RegExp(
  `^(?:the )?${namedOrgan}(?:, ${namedOrgan})*(?: and ${namedOrgan})? (?:is|are) (?:clear|normal(?: in size(?: and echotexture)?)?)\\.?$`,
);
const place = ` in (?:the )?(?:${side} )?${anatomy}`;
const noun =
  "(?:mass(?:es)?|lesions?|nodules?|cysts?|calcul(?:us|i)|(?:gall)?stones?|hydronephrosis|effusions?|consolidation|cardiomegaly|st[- ](?:segment[- ])?(?:elevation|depression)|(?:atrial )?(?:fibrillation|flutter)|complete heart block|(?:second|third|2nd|3rd)[- ]degree heart block|atypia|malignancy|carcinoma|neoplasms?)";
const size = /(\d+(?:\.\d+)?(?:\s*[x×*]\s*\d+(?:\.\d+)?)*)\s*(?:(mm|cm)\b)?/gi;
const descriptor =
  /\b(?:(?:hetero|homo)gene?ous|solid|cystic|round(?: to oval)?|oval|simple|complex|(?:well|ill)[ -]defined|(?:hypo|hyper|iso)[ -]?echoic|anechoic|echogenic|tiny|non[ -]?obstructing|small|large|focal|mobile|thin[ -]walled|measuring|approximately)\b(?: *[,-])?/gi;
const knownPart = new RegExp(
  `\\b(?:${noun}|${side}|a|an|the|multiple|there is|in size|in diameter|in|of|is|seen|noted|at \\d{1,2} o['’]clock)\\b`,
  "gi",
);

export function withoutSizes(sentence: string) {
  return sentence.replace(size, (text, _, unit) => (unit ? " " : text));
}

export function knownAlert(sentence: string) {
  if (/\b(?:left|right|lt|rt) of\b/i.test(sentence)) return false;
  return !withoutSizes(siteText(sentence))
    .replace(sites, " ")
    .replace(descriptor, " ")
    .replace(knownPart, "")
    .replace(/\.$/, "")
    .trim();
}

const modifiers = `(?:(?:focal|${side}|${anatomy}) )*`;
const findingNoun = `${modifiers}${noun}`;
const findings = `${findingNoun}(?:(?:, ?| )(?:and |or )?${findingNoun})*`;
const observed = " (?:is |was )?(?:seen|noted|detected|identified)";
export const absent = new RegExp(
  `^no (?:evidence of )?${findings}(?:${place}(?:${observed})?|${observed}(?:${place})?)?\\.?$`,
);
export const resolved = new RegExp(
  `^ *(?:impression: *)?(?:the )?(?:previously (?:seen|noted) )?${findingNoun}(?:${place})? (?:(?:has|have) (?:completely )?(?:resolved|disappeared)|(?:is|are) no longer (?:seen|present|visible))\\.?$`,
  "i",
);

export const otherClear =
  /^no (?:free fluid(?: in (?:the )?(?:pod|pelvis|abdomen))?|lymphadenopathy)(?: is seen)?\.?$/;
export const cystReference =
  /(?<!\b(?:no|without) )\b(?:another|similar|second|third|fourth|2nd|3rd|4th|others?(?! (?:organs|viscera|structures)\b)|further|additional|(?:one|two|three|few|several|a number) more|one (?:is )?also|(?:smaller|larger|identical) (?:\d+(?:\.\d+)? ?(?:mm|cm) )?one)\b/i;

export function statement(text: string) {
  return text
    .toLowerCase()
    .replace(/\s+/g, " ")
    .replace(/^impression: */, "");
}

const clauseBreak = /\b(?:but|however|although|though)\b|[;:]/i;

/** The largest printed size in a sentence, in millimetres, or 0 when it prints none. */
export function largestMm(sentence: string) {
  let largest = 0;
  const measured = sentence.replace(/(\d)\s+(?:to|or)\s+(?=\d)/gi, "$1x");
  for (const [, numbers = "", unit = ""] of measured.matchAll(size)) {
    if (!unit) continue;
    const factor = unit.toLowerCase() === "cm" ? 10 : 1;
    for (const number of numbers.split(/[x×*]/)) {
      largest = Math.max(largest, Number(number) * factor);
    }
  }
  return largest;
}

const small = (
  "one two three four five six seven eight nine ten eleven twelve " +
  "thirteen fourteen fifteen sixteen seventeen eighteen nineteen"
).split(" ");
const tens = "twenty thirty forty fifty sixty seventy eighty ninety".split(" ");
const ones = small.slice(0, 9).join("|");
const numberWords = new RegExp(
  `\\b(?:(${tens.join("|")})(?:[ -](${ones}))?|zero|nought|${small.join("|")})\\b`,
  "g",
);

const pointModifiers =
  "widest|largest|greatest|broadest|longest|deepest|maximum|maximal|this|its|the|same";
const decimal = new RegExp(
  String.raw`\b(?:(\d+)[ -]|(?<!\b(?:${pointModifiers})[ -]))point((?:[ -](?:\d+|oh?))+)\b`,
  "g",
);
const dimensions = String.raw`\d+(?:\.\d+)?(?: ?[x×*] ?\d+(?:\.\d+)?)*`;
const cystSize = `${dimensions} ?(?:cm|mm)`;
const goneCyst = new RegExp(
  "^(?:the )?(?:previously (?:seen|noted) )?" +
    `(?:${cystSize} ${modifiers}cysts?|${modifiers}cysts?(?: (?:of|measuring) ${cystSize})?)` +
    `(?:${place})? ` +
    "(?:(?:has|have) (?:completely )?(?:resolved|disappeared)|(?:is|are) (?:no longer (?:seen|present|visible)|not seen now))\\.?$",
);
const bracket = new RegExp(`\\b(${dimensions})(?: ?\\((${dimensions})\\))?`, "g");

export function writtenSizesToDigits(sentence: string) {
  const values = (text: string) => text.split(/[x×*]/).map(Number).join("x");
  return sentence
    .toLowerCase()
    .replace(/\s+/g, " ")
    .replace(/[\u2010-\u2013]/g, "-")
    .replace(numberWords, (word, ten, digit) => {
      if (word === "zero" || word === "nought") return "0";
      if (ten) return String((tens.indexOf(ten) + 2) * 10 + small.indexOf(digit) + 1);
      return String(small.indexOf(word) + 1);
    })
    .replace(/\b(?:(?:(\d)|a) )?hundred(?:[ -](?:and )?(\d{1,2}))?\b/g, (_, count = 1, rest = 0) =>
      String(count * 100 + Number(rest)),
    )
    .replace(
      decimal,
      (_, whole = "0", digits) => whole + "." + digits.replace(/oh?/g, "0").replace(/[ -]/g, ""),
    )
    .replace(
      /(\d) (?:and|&) (?:(?:(?:a|1)[ -])?(half|quarter)|3[ -]quarters?)\b/g,
      (_, digit, part) => digit + (part === "half" ? ".5" : part ? ".25" : ".75"),
    )
    .replace(/\bhalf a\b/g, "0.5")
    .replace(/-?\b(?:by|into|cross)\b-?/g, "x")
    .replace(bracket, (text, first, repeat) =>
      repeat && values(first) === values(repeat) ? first : text,
    )
    .replace(/(?<![a-z])-?(cm|mm|(?:centi|milli)met(?:re|er))s?\b/g, (_, unit) => unit[0] + "m");
}

/**
 * Tells whether a rule matches a sentence as a positive statement.
 *
 * @remarks
 * A negation word earlier in the same clause cancels the match, so "No focal mass lesion" and "Negative for
 * Intraepithelial Lesion" never count. A phrase that holds its own negation, such as "could not be seen separate", still counts.
 */
function saysPositive(rule: AlertRule, sentence: string, readWords = true) {
  if (!rule.says.test(sentence)) return false;
  if (resolved.test(sentence.replace(/\s+/g, " "))) return false;
  if (
    rule.minSizeMm &&
    largestMm(sentence) < rule.minSizeMm &&
    (!readWords || largestMm(writtenSizesToDigits(sentence)) < rule.minSizeMm)
  ) {
    return false;
  }
  return sentence.split(clauseBreak).some((clause) => {
    const match = rule.says.exec(clause);
    return match && !negation.test(clause.slice(0, match.index));
  });
}

export function alertsAsPrinted(sentence: string) {
  return studyAlertRules.some((rule) => saysPositive(rule, sentence, false));
}

type StudyTexts = (string | null | undefined)[];

function clearSentence(sentence: string) {
  const text = statement(sentence);
  return (
    absent.test(text) ||
    resolved.test(text) ||
    normalStudy.test(text) ||
    normalOrgans.test(text) ||
    otherClear.test(text) ||
    (/\bcysts?\b/.test(text) && goneCyst.test(writtenSizesToDigits(text)))
  );
}

/** Findings can describe a second cyst or qualify a resolution, so either must keep the alert. */
function cystGone(sentences: string[], detail?: string | null) {
  if (!sentences.some((line) => /\bcysts?\b/i.test(line)) || !sentences.every(clearSentence)) {
    return false;
  }
  return !sentencesOf([detail]).some((sentence) => {
    if (continuation.test(sentence)) return true;
    if (clearSentence(sentence)) return false;
    return (
      /\bcyst/i.test(sentence) ||
      cystReference.test(statement(sentence)) ||
      largestMm(sentence) >= cystThresholdMm ||
      largestMm(writtenSizesToDigits(sentence)) >= cystThresholdMm
    );
  });
}

export function alertLine(texts: StudyTexts, detail?: string | null) {
  const sentences = sentencesOf(texts);
  return cystGone(sentences, detail) ? undefined : ungatedAlertLine(sentences);
}

/**
 * Finds the first printed sentence that marks a study as one to ask the doctor about, or undefined.
 *
 * @remarks
 * Each sentence is checked alone, sizes in digits first, so a size in words never replaces a quoted line.
 * ponytail: a negation in the same clause hides a later positive phrase ("No hydronephrosis, 6 mm calculus"). Add a
 * scoped negation window if real reports print that shape.
 */
export function ungatedAlertLine(sentences: string[]) {
  return (
    sentences.find(alertsAsPrinted) ??
    sentences.find((sentence) => studyAlertRules.some((rule) => saysPositive(rule, sentence)))
  );
}

const continuation = /^(?:due to|because|secondary to|owing to|separately|partially|as|on)\b/i;

/** A continuation may qualify a resolution, but joining alone can hide a separate positive finding. */
export function sentencesOf(texts: StudyTexts) {
  return texts.flatMap((text) => {
    const lines = (text ?? "").split("\n").map((line) => line.trim());
    return lines.flatMap((line, index) => {
      if (!line) return [];
      const sentences = line.split(/(?<=\.)\s+/);
      const last = sentences.at(-1)!;
      const next = lines[index + 1];
      if (
        next &&
        (/^[a-z(]/.test(next) || continuation.test(next)) &&
        resolved.test(last.replace(/\s+/g, " "))
      ) {
        sentences.push(last + " " + next);
      }
      return sentences;
    });
  });
}

/** Lists the keys of every alert rule that the texts state as positive, so two studies can be compared rule by rule. */
export function alertKeys(texts: StudyTexts, detail?: string | null) {
  return reportKeys(texts, detail).found;
}

/** A sized resolution cannot confirm an alert, but must still block settlement as it did before. */
export function reportKeys(texts: StudyTexts, detail?: string | null) {
  const sentences = sentencesOf(texts);
  const stated = ungatedAlertKeys(sentences);
  const found = stated.has("cyst") && cystGone(sentences, detail) ? new Set<string>() : stated;
  return { stated, found };
}

export function sentenceKeys(sentence: string) {
  return ungatedAlertKeys(sentencesOf([sentence]));
}

function ungatedAlertKeys(sentences: string[]) {
  return new Set(
    studyAlertRules
      .filter((rule) => sentences.some((sentence) => saysPositive(rule, sentence)))
      .map(({ key }) => key),
  );
}
