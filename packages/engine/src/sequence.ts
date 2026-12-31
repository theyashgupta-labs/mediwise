import { catalogWithStudiesByKey, isLabEcg, markers, studyMarkers } from "./catalog/index.js";
import { mergeEcg } from "./ecg.js";
import { heldCountKey } from "./normalise.js";
import { linkOnlyNegation, negation } from "./patterns/negation.js";
import {
  absent,
  alertKeys,
  alertLine,
  alertsAsPrinted,
  goneCyst,
  knownAlert,
  largestMm,
  normalOrgans,
  normalStudy,
  resolved,
  sentencesOf,
  studyAlertRules,
  withoutSizes,
  writtenSizesToDigits,
} from "./patterns/study-alerts.js";
import { covers, side, sides, sites, sitesOf, type Sites } from "./patterns/study-sites.js";
import { withUnit } from "./rank.js";
import { pickMarkers, repeatReading } from "./readings.js";
import { whiteCellRank } from "./status.js";
import type {
  FindingDraft,
  FindingSeverity,
  LaterVisit,
  MarkerStatus,
  Settlement,
  Visit,
  VisitMarker,
  VisitStudy,
} from "./types.js";

export const repeatStudyDays = 90;
export const repeatMarkerDays = 30;
const cadenceDates = 5;

const names = new Map([...markers, ...studyMarkers].map((entry) => [entry.key, entry.name]));
const catalogNames = [...catalogWithStudiesByKey.values()]
  .map(({ name }) => name)
  .sort((a, b) => b.length - a.length);

export function daysBetween(from: string, to: string) {
  return Math.round((Date.parse(to) - Date.parse(from)) / 86_400_000);
}

/**
 * Gives the median number of days between the newest report dates of a profile, or null with fewer than three dates.
 *
 * @remarks
 * It tells a weekly history from a yearly one, so the stale line and the repeat rule fit how often this person tests.
 */
export function typicalGapDays(dates: string[]) {
  const newest = [...new Set(dates)].sort().slice(-cadenceDates);
  if (newest.length < 3) return null;
  const gaps = newest
    .slice(1)
    .map((date, i) => daysBetween(newest[i]!, date))
    .sort((a, b) => a - b);
  return gaps[Math.floor(gaps.length / 2)]!;
}

/**
 * Tells whether a marker measured again `days` after an earlier value repeats it, so the two values belong together.
 *
 * @remarks
 * A person who tests every week or month measures the marker again by habit. For them only a recheck of a watch or risk
 * value counts. An unknown gap (fewer than three report dates) counts as a long one.
 */
export function repeatsMarker(
  days: number,
  earlier: MarkerStatus | null,
  typicalGap: number | null,
) {
  if (days <= 0 || days > repeatMarkerDays) return false;
  return (
    earlier === "watch" ||
    earlier === "risk" ||
    typicalGap === null ||
    typicalGap > repeatMarkerDays
  );
}

export const modalityWords: [string, RegExp][] = [
  ["mammogram", /mammo/],
  ["ultrasound", /\b(usg|ultra ?sound|sonography|tvs|tas|doppler|echo)/],
  ["ct", /\b(ct|cect|ncct|hrct)\b|computed tomography/],
  ["mri", /\bmri\b|magnetic resonance/],
  ["x-ray", /x ?ray|radiograph|\bcxr\b/],
  ["ecg", /\b(ecg|ekg)\b/],
];

const kindModality: Record<string, string> = {
  ultrasound: "ultrasound",
  xray: "x-ray",
  ct: "ct",
  mri: "mri",
  ecg: "ecg",
};

const regionWords: [string, RegExp][] = [
  ["abdomen", /(?<!trans ?)abdom|\b(kub|kidneys?|renal|liver|gall ?bladder|hepat\w*)\b/],
  ["pelvis", /pelvi|\b(tvs|tas|transvaginal|uterus|ovar\w*|adnex\w*|endometri\w*)\b/],
  ["breast", /breast|mammo/],
  ["chest", /\b(chest|thora\w*|lungs?|heart|cardiac|echo\w*)\b/],
  ["neck", /\b(neck|thyroid|carotid)\b/],
  ["head", /\b(head|brain|skull|sinus\w*|orbits?)\b/],
  [
    "limb",
    /\b(limbs?|arms?|legs?|knees?|hips?|shoulders?|ankles?|wrists?|elbows?|hands?|feet|foot)\b/,
  ],
  ["whole body", /whole body/],
];

function printed(study: Pick<VisitStudy, "bodyRegion">) {
  return (study.bodyRegion ?? "")
    .toLowerCase()
    .replace(/[^a-z]+/g, " ")
    .trim();
}

/** Names the modality of a study from its printed name, else from its kind, or null for a kind that is not imaging. */
export function modality(study: Pick<VisitStudy, "kind" | "bodyRegion">) {
  const name = printed(study);
  return (
    modalityWords.find(([, words]) => words.test(name))?.[0] ?? kindModality[study.kind] ?? null
  );
}

/**
 * Lists the body regions a study covers, from a small fixed list.
 *
 * @remarks
 * A printed name with no known region word keeps its whole printed name, so two odd names still match when they are equal.
 */
function regions(study: Pick<VisitStudy, "bodyRegion">) {
  const name = printed(study);
  const found = regionWords.filter(([, words]) => words.test(name)).map(([key]) => key);
  return new Set(found.length > 0 ? found : name ? [name] : []);
}

/** Tells whether two studies have the same modality and cover at least one same body region. */
export function sameStudy(
  a: Pick<VisitStudy, "kind" | "bodyRegion">,
  b: Pick<VisitStudy, "kind" | "bodyRegion">,
) {
  const kind = modality(a);
  if (!kind || kind !== modality(b)) return false;
  const other = regions(b);
  return [...regions(a)].some((key) => other.has(key));
}

function studyDate(visit: Pick<Visit, "date">, study: VisitStudy) {
  return study.performedAt ?? visit.date;
}

/**
 * Gives the lab of a study: the lab of its own file, or the report's lab when the study carries no lab field at all.
 *
 * @remarks
 * A null lab means the file prints none, and the report's lab could be another centre, so it never stands in.
 */
function studyLab(visit: Pick<Visit, "labName">, study: VisitStudy) {
  return study.labName !== undefined ? study.labName : visit.labName;
}

/**
 * Gives the days from a study of `a` to the same study in `b` within 90 days, or undefined when `b` repeats no study of `a`.
 *
 * @remarks
 * The dates are the study dates, because one report can hold studies of several dates.
 */
export function repeatGap(a: Pick<Visit, "date" | "studies">, b: Pick<Visit, "date" | "studies">) {
  for (const study of a.studies) {
    for (const other of b.studies) {
      const days = daysBetween(studyDate(a, study), studyDate(b, other));
      if (Math.abs(days) <= repeatStudyDays && sameStudy(study, other)) return days;
    }
  }
  return undefined;
}

/** Finds the sentence of a later study that speaks about the same alert rules, negated or not, else its first sentence. */
function answerLine(study: VisitStudy, keys: Set<string>) {
  const sentences = sentencesOf([study.impression, study.result]);
  const rules = studyAlertRules.filter(({ key }) => keys.has(key));
  return (
    sentences.find((sentence) =>
      rules.some(({ says }) => new RegExp(says.source, "i").test(sentence)),
    ) ??
    sentences[0] ??
    ""
  );
}

/**
 * Lists the regions a later study must cover to settle the alert.
 *
 * @remarks
 * A sentence may omit the affected region or name only a region that looks normal.
 */
function wantedRegions(study: VisitStudy, alerts: string[]) {
  const covered = regions(study);
  const wanted = new Set<string>();
  for (const sentence of alerts) {
    if (mixed.test(sentence)) return [...covered];
    const named = [...regions({ bodyRegion: sentence })].filter((key) => covered.has(key));
    if (!named.length) return [...covered];
    for (const key of named) wanted.add(key);
  }
  return [...wanted];
}

function studyName(study: VisitStudy) {
  const name = printed(study).replace(/\br\b/g, "right").replace(/\bl\b/g, "left");
  if (!regions(study).has("chest")) return name;
  return name.replace(/\b(left|right|lt|rt) (lateral|decubitus)\b/g, "");
}

function scanSites(study: VisitStudy) {
  const name = studyName(study);
  return sitesOf(name, sides(name));
}

const pluralFinding =
  /\b(?:two|multiple|both|bilateral|masses|lesions|nodules|cysts|calculi|stones|gallstones|effusions)\b/i;
const mixed = /\b(normal|unremarkable)\b/i;

const joinsSites =
  /&|\b(and|compressing|abutting|involving|extending|displacing|invading|encasing|infiltrating)\b/i;

const separateFromFinding = /\bseparate(?:ly)? from (?:it|(?:the|this) (mass|lesion))\.?$/;
const otherClear =
  /^no (?:free fluid(?: in (?:the )?(?:pod|pelvis|abdomen))?|lymphadenopathy)(?: is seen)?\.?$/;
const limitation =
  /\b(?:not (?:(?!not )\w+ )*(?:visuali[sz]ed|assessed|evaluated|examined|seen|visible|identified|imaged|included|scanned|studied)|non[ -]?visuali[sz](?:ed|ation)|could not|cannot|can not|couldn't|unable to|obscured|limited|limitations?|sub[ -]?optimal|(?:poorly|suboptimally|partially) (?:seen|visuali[sz]ed)|non[ -]?diagnostic|degraded|poor view|incomplete|inadequate)\b/i;

function statement(text: string) {
  return text
    .toLowerCase()
    .replace(/\s+/g, " ")
    .replace(/^impression: */, "");
}

const adequate =
  /^(?:(?:smear|specimen|sample) is )?(?:(?:satisfactory|adequate)(?: for evaluation)?|satisfactory for evaluation; endocervical\/transformation zone component present)\.?$/i;

function adequateSample(study: VisitStudy) {
  const text = study.adequacy?.trim().replace(/\s+/g, " ");
  return !text || adequate.test(text);
}

const maxFindingsLength = 20_000;
const sizedKeys = new Set(
  studyAlertRules.filter(({ minSizeMm }) => minSizeMm !== undefined).map(({ key }) => key),
);
const measuredOvarianCyst = /\d\s*(?:mm|cm) cysts? in (?:the )?(?:right|left) ovary$/i;
const measurementStart = /^[-–•*(~\s]*(?:\d|approx|largest|(?:it )?(?:measur|size|dimension))/i;
const cystLimit = studyAlertRules.find(({ key }) => key === "cyst")!.minSizeMm!;
const wordSize =
  /\b(?:one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety|hundred|half)[\s-]+(?:mm|cms?|(?:milli|centi)met(?:re|er)s?)\b/i;
const organSize = new RegExp(
  `^(?:the )?(?:${side} )?(uterus|liver|spleen|prostate|kidney) measures ` +
    "\\d+(?:\\.\\d+)?(?: x \\d+(?:\\.\\d+)?)* (?:mm|cm)\\.$",
  "i",
);

/** Wrapped lines share a sentence's anatomy, including sites printed after the cyst. */
function mentionSites(units: string[], says: RegExp) {
  const mentions = new Map<number, Sites>();
  let end = 0;
  for (const [i, unit] of units.entries()) {
    if (!unit.endsWith(".") && i + 1 < units.length) continue;
    const start = end;
    end = i + 1;
    const sentence = units.slice(start, end);
    const first = sentence.findIndex((part) => says.test(part));
    if (first < 0) continue;
    const text = sentence.join(" ");
    mentions.set(start + first, sitesOf(text, sides(text)));
  }
  return mentions;
}

function withoutOtherOrganSize(unit: string, organs: Set<string>) {
  const organ = organSize.exec(unit)?.[1]?.toLowerCase();
  return organ && !organs.has(organ) ? "" : unit;
}

function clearUnit(unit: string, previous?: string) {
  if (!unit.endsWith(".") || (previous && !previous.endsWith("."))) return false;
  const value = statement(unit);
  return [absent, resolved, normalOrgans, otherClear].some((rule) => rule.test(value));
}

function uterusAfterOvarianCyst(unit: string, previous?: string) {
  return (
    /^Uterus measures \d+(?:\s*x\s*\d+)?\s*mm\.?$/.test(unit) &&
    measuredOvarianCyst.test(previous?.replace(/\.$/, "") ?? "")
  );
}

function runCandidates(run: string[], key: string) {
  const found = new Set([key]);
  const bilateral = run.some((unit) => sides(unit.split(sites).at(-1)!, []).length > 0);
  const candidates = [{ sentence: run.join(" "), found }];
  for (const [index, sentence] of run.entries()) {
    candidates.push({ sentence, found });
    if (index) {
      const pair = run[index - 1] + " " + sentence;
      candidates.push({ sentence: pair, found });
      if (bilateral) candidates.push({ sentence: "bilateral " + pair, found });
    }
    if (bilateral) candidates.push({ sentence: "bilateral " + sentence, found });
  }
  return candidates;
}

/** A leading measurement without a side may apply to either side of the named organ. */
function wideCandidates(
  run: string[],
  first: number,
  organs: Set<string>,
  key: string,
  limit: number,
  prior?: string[],
) {
  if (prior && prior.length === run.length && run.every((unit, i) => unit === prior[i])) return [];
  const measured = run.map((unit) => withoutOtherOrganSize(unit, organs).replace(/X/g, "x"));
  const text = measured.join(" ");
  if (
    largestMm(text) < limit &&
    !wordSize.test(text) &&
    !/\d/.test(withoutSizes(measured.slice(first).join(" ")))
  ) {
    return [];
  }
  const candidates = runCandidates(run, key);
  const prefix = measured.slice(0, first).join(" ");
  if (!sides(prefix, []).length && (largestMm(prefix) >= limit || wordSize.test(prefix))) {
    for (const sentence of organs) candidates.push({ sentence, found: new Set([key]) });
  }
  return candidates;
}

const cystReference =
  /(?<!\b(?:no|without) )\b(?:another|similar|second|third|fourth|2nd|3rd|4th|others?(?! (?:organs|viscera|structures)\b)|further|additional|(?:\d+|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety|hundred|few|several|a number|many|multiple|numerous|some|couple|dozen) more|one (?:is )?also|(?:smaller|larger|identical),? (?:\(?\d+(?:\.\d+)?(?:(?:[ -]?(?:mm|cm))? ?(?:[x×*]|by) ?\d+(?:\.\d+)?)*[ -]?(?:mm|cm)\)? )?one)\b/i;

const measuredCystReference =
  /(?:\b(?:larger|smaller|identical) ones|(?<![a-z])(?:mm|cm|(?:milli|centi)met(?:re|er))s?\)?(?:,? (?!an?\b)[a-z-]{1,24}){0,8},? ones?)\b/i;

const dimension = String.raw`\d{1,6}(?:\.\d{1,6})?`;
const dimensions = String.raw`${dimension}(?:(?: ?[mc]m)? ?[x×*] ?${dimension}){0,2}`;
const cystMeasurement = String.raw`${dimensions} ?[mc]m`;
const sharedUnit = new RegExp(
  String.raw`(\d)(?=(?:(?:, ?|,? and | to )${dimensions}){1,2} ?([mc]m)\b)`,
  "g",
);
const listedSize = String.raw`${dimensions}(?: ?[mc]m)?`;
const adjectives = String.raw`(?:,? (?!(?:and|with|shows?|no|an?)\b)[a-z-]{1,24}){0,8}`;
const sizedOne = new RegExp(String.raw`\bsized${adjectives} one\b`, "gi");
const cystLocation =
  "(?: is (?:seen|noted|identified|visuali[sz]ed) in(?: the)?(?: [a-z-]{1,24}){1,4})?";
const measurement = cystLocation + ",? measur(?:ing|es|ed)";
const directionalOne = String.raw`(\b(?:left|right|lt|rt|other) )?\bone`;
const measuredOne = new RegExp(String.raw`${directionalOne}(?=${measurement}\b)`, "gi");
const originalOne = new RegExp(measuredOne.source + "(?! is visuali[sz]ed)", "gi");
const priorMeasurement =
  "(?: (?:is|are) (?:seen|noted|identified|visuali[sz]ed) in(?: [a-z-]{1,24}){1,8})?,? measur(?:ing|es|ed)";
const priorMeasuredOne = new RegExp(
  String.raw`${directionalOne}(?=(?:${priorMeasurement}| up to)\b)`,
  "gi",
);
const wrappedSize = new RegExp(String.raw`\((${cystMeasurement})\)`, "gi");
const priorAdjectives =
  String.raw`(?:,? (?!(?:and|with|shows?|no|an?|one)\b)[a-z-]{1,24}){0,8}` +
  String.raw`(?: and (?!one\b)[a-z-]{1,24})?,?`;
const priorSizedOne = new RegExp(
  String.raw`(?:sized|[mc]ms?)${priorAdjectives} one\b(?!${measurement}\b)`,
  "gi",
);
const pairedOrgan =
  /\b(?:kidneys?|renal|ovar(?:y|ies|ian)|adnexal?|adrenals?|ureters?|breasts?|lungs?|testis|testes|testicular)\b/i;
const qualifier = "(?:approx(?:imately)? |about |up ?to )?";
const pairedOrganSize = new RegExp(
  String.raw`^(?:the )?(?:${side} )?${pairedOrgan.source} measures ${qualifier}\d`,
  "i",
);
const findingNoun = "(?:focus|foci|lesions?|areas?)";
const focusOrArea = /\b(?:focus|foci|areas?)\b/i;
const largestFinding = new RegExp(
  String.raw`\b(?:the )?largest(?: (?:one|1))? measur(?:es|ing) ${qualifier}${cystMeasurement}\b`,
  "gi",
);
const secondFinding = new RegExp(
  `^ *(?:one|1) is ${qualifier}${cystMeasurement},? (?:and )?the other (?:one|1) ` +
    String.raw`measur(?:es|ing) ${qualifier}${cystMeasurement}\b`,
  "i",
);
const anechoicLabel = new RegExp(
  String.raw`${sites.source}: ${qualifier}${cystMeasurement}, anechoic ${findingNoun}\b`,
  "gi",
);
const countedMore =
  /(?<!\b(?:no|without) )\b[1-9]\d* more (?:are|is) (?:seen|noted|identified|visuali[sz]ed)\b/i;
const relatedFocus = `(?:similar|identical|smaller|larger) ${findingNoun}`;
const findingInPair =
  String.raw`\b${findingNoun}(?= (?:(?:is|are) (?:also )?(?:seen|noted|present|identified|visuali[sz]ed) )?` +
  `(?:in|within) (?:both|each|bilateral) (?:the )?${pairedOrgan.source})|`;
const pairedDescription = String.raw`(?:(?!(?:no|normal)\b)[a-z-]{1,24} ){0,4}?${findingNoun}\b`;
const pairedFinding = new RegExp(
  findingInPair +
    String.raw`\b(?:both|each) ${pairedOrgan.source} (?:shows?|has|have) (?:an? )?` +
    pairedDescription,
  "i",
);
const widePairedFinding = new RegExp(
  findingInPair +
    String.raw`\b(?:both|each) (?:the )?${pairedOrgan.source} (?:are normal in size and )?` +
    String.raw`(?:shows?|has|have) (?:(?:an?|\d+) )?` +
    pairedDescription,
  "i",
);
const locatedFinding = new RegExp(
  String.raw`^(?:,? measur(?:ing|es|ed) ${qualifier}(?:${dimension} to )?${cystMeasurement})?,? ` +
    "(?:(?:is|was) )?(?:seen|noted|identified|visuali[sz]ed) (?:in|within|at|on|near)\\b" +
    String.raw`(?! (?:(?:the|its|their) )?(?:${side} )?(?:normal position|renal (?:fossae?|bed))\b)`,
);
const sizeStart = String.raw`(?<!\d\.|[x×*] ?)(?<!\bmeasur(?:es|ing|ed) ${qualifier})`;
const describedCystWords = /\bones?\b|sized|measur|focus|foci|lesion|area/i;

function describedPattern(extra = "", listedNoun = "ones") {
  return new RegExp(
    String.raw`(?=(\b(?<!\b(?:no|without|grade|seg(?:ment)?|no (?:larger|smaller|identical|similar)) )` +
      String.raw`(?:(?:ones|${relatedFocus})${measurement} ${qualifier}(?:${dimension} to )?${cystMeasurement}|` +
      String.raw`${sizeStart}(?:${listedSize}, )?${listedSize},? and ${dimensions} ?([mc]m)${adjectives} ${listedNoun}|` +
      String.raw`${sizeStart}${cystMeasurement}(?:[- ]sized${adjectives} ones|` +
      String.raw`${adjectives},? ${relatedFocus})${extra})\b))`,
    "g",
  );
}

const describedCystReference = describedPattern();
const sizedNoun = "(?:ones?|focus|foci|areas?)";
const priorCystReference = describedPattern(
  String.raw`|${sizedNoun}(?:${priorMeasurement}| up to) ${qualifier}(?:${dimension} to )?${cystMeasurement}|` +
    String.raw`${sizeStart}${cystMeasurement}(?:[- ]sized)?${priorAdjectives} ${sizedNoun}`,
  "(?:ones|foci|areas)",
);
const organBeforeSize = new RegExp(`${sites.source} (?:is|are|measures?|span) ${qualifier}$`, "i");
const organLabel = new RegExp(`${sites.source}: ${qualifier}$`, "i");
const cystFinding = new RegExp(String.raw`\b(?:cysts?|${findingNoun})\b`);
const findingAfterSize = String.raw`(?:(?!with |shows? |and (?:an?|small|tiny|shows?) )[a-z-]{1,24} ){0,6}${cystFinding.source}(?! of\b)`;
const axis = "(?:length|width|height|depth)";
const organMeasurement = new RegExp(
  String.raw`(?<!\b(?:in|on) (?:the )?(?:${side} )?)` +
    String.raw`(?:${sites.source}(?: (?:span|length|size))?|\b(?:left|right|lt|rt|other)(?: 1\b)?|^it\b)` +
    String.raw`(?: (?:is|are|appears?) normal in size(?:,? (?:and )?(?:shape|echotexture)){0,2},?(?: and)?)?` +
    String.raw`(?: (?:measur(?:es?|ed|ing)|is|are|of):? | ?[:(]? ?(?!${qualifier}${cystMeasurement},? ?${findingAfterSize}))` +
    String.raw`${qualifier}${cystMeasurement}\b(?: in ${axis} and ${cystMeasurement} in ${axis}\b)?`,
  "gi",
);
const nextSize = new RegExp(
  String.raw`^(?:[-•] ?)?(?:(?:it )?measures|size|measuring):? ?${qualifier}(${cystMeasurement})\b`,
);
const kidneyPair = new RegExp(
  String.raw`^(${dimension})(?: ?([mc]m))? ?[x×*] ?(${dimension}) ?([mc]m)$`,
);
const normalStatements = new Set([
  "normal study",
  "right kidney is normal",
  "left kidney is normal",
  "both kidneys are normal in outline",
  "corticomedullary differentiation is preserved",
  "the renal pelvis is normal",
  "right renal cortex is preserved",
  "no focal abnormality is seen",
  "urinary bladder is well distended",
]);
const negativeScan =
  /^no (?:hydronephrosis|calculus|cyst|mass|focal lesion|free fluid|collecting system dilatation)(?: is seen)?$/;
const kidneyLabel = "(?:(?:right|left) )?kidney";
const kidneyReading = `${kidneyLabel}(?: measures| is|:) (${cystMeasurement})`;
const smallFocus = "(?:small|tiny) (?:echogenic )?";
const kidneySentences = [
  new RegExp(`^(?:the )?${kidneyReading}(?: and the ${kidneyReading})?$`),
  new RegExp(
    `^${kidneyLabel}: (${cystMeasurement}), ${smallFocus}(?:focus|foci)(?: in the (?:upper|lower|mid) pole)?$`,
  ),
  new RegExp(
    `^${kidneyLabel} is normal in size, shape, position and echotexture, measures (${cystMeasurement}) ` +
      `(?:and shows|with) a ${smallFocus}focus(?: in the (?:upper|lower) pole)?$`,
  ),
  new RegExp(
    `^(?:right|left) kidney measures (${cystMeasurement}) and shows a small focus in the lower pole ` +
      `while left kidney measures (${cystMeasurement})$`,
  ),
];
const measuredFocus = new RegExp(
  `^(?:a )?${smallFocus}focus of (${dimension}) mm in (?:the )?(?:right|left) kidney` +
    `(?:, ivc (${dimension}) mm)?$`,
);
const standaloneSize = new RegExp(String.raw`^${cystMeasurement}(?:,|$| in (?:span|length)\b)`);
const sizeAtLineEnd = new RegExp(
  String.raw`(: ${qualifier}${cystMeasurement}s?)\n(?![x×*]|by\b)`,
  "gi",
);

const equipment =
  /\b(?:probes?(?! tenderness\b)|transducers?|gel[ -]?pads?|(?<!\b(?:tumou?r|soft) )markers?|calibration|stand[ -]?offs?|spacers?|(?<!\bgr[ae]y[ -])scales?|scan windows?|overlays?|image (?:frames?|box(?:es)?)|reference bars?|guides?|rulers?|templates?|settings?(?! of\b))\b/i;

function isKidneySize(size: string) {
  const pair = kidneyPair.exec(size);
  if (!pair) return false;
  const [, first, firstUnit, second, unit] = pair;
  const a = Number(first) * ((firstUnit ?? unit) === "cm" ? 10 : 1);
  const b = Number(second) * (unit === "cm" ? 10 : 1);
  const long = Math.max(a, b);
  const short = Math.min(a, b);
  return long >= 80 && long <= 140 && short >= 30 && short <= 65;
}

function harmlessReport(study: VisitStudy) {
  if (/\d/.test(study.bodyRegion ?? "")) return false;
  return [study.findings, study.impression, study.result].every((field) => {
    const lines = sentencesOf([field]).map((line) => line.toLowerCase().replace(/\.$/, ""));
    return lines.every((line) => {
      if (normalStatements.has(line) || negativeScan.test(line)) return true;
      const focus = measuredFocus.exec(line);
      if (focus) return Number(focus[1]) < 10 && (!focus[2] || Number(focus[2]) <= 35);
      return kidneySentences.some((pattern) => {
        const match = pattern.exec(line);
        return match && isKidneySize(match[1]!) && (!match[2] || isKidneySize(match[2]));
      });
    });
  });
}

function sizedSummary(text: string, cystAlert: boolean) {
  if (wordSize.test(text)) return true;
  if (!/\d/.test(text)) return false;
  function large(measured: string) {
    const digits = writtenSizesToDigits(measured);
    return largestMm(digits.replace(sharedUnit, "$1$2")) >= cystLimit;
  }
  if (cystReference.test(text) || measuredCystReference.test(text)) return large(text);
  const sentences = sentencesOf([text]);
  const filtered = sentences.filter((sentence) => !organSize.test(sentence));
  if (large(filtered.join(" "))) return true;
  if (!cystAlert || filtered.length === sentences.length) return false;
  const organs = new Set<string>();
  for (const sentence of filtered) {
    if (resolved.test(sentence.replace(/\s+/g, " "))) continue;
    for (const clause of sentence.split(/\b(?:but|however|although|though)\b|[;:]/i)) {
      const cyst = /\bcyst/i.exec(clause);
      if (!cyst || negation.test(clause.slice(0, cyst.index))) continue;
      for (const { site } of sitesOf(clause)) organs.add(site);
    }
  }
  return organs.size > 0 && large(sentences.map((s) => withoutOtherOrganSize(s, organs)).join(" "));
}

const negativeRenalList = "no calculus, hydronephrosis or collection";
const renalDimensions = String.raw`(${dimension} ?[x×] ?${dimension} ?[mc]m)`;
const negativeRenalReports = [
  new RegExp(
    `^${negativeRenalList} is seen in the right kidney and it measures ${renalDimensions}$`,
  ),
  new RegExp(
    `^right kidney measures ${renalDimensions} ${negativeRenalList} is seen ` +
      `left kidney measures ${renalDimensions}$`,
  ),
  new RegExp(String.raw`^1\) ${negativeRenalList} 2\) right kidney measures ${renalDimensions}$`),
];

function hasOnlyNegativeRenalList(text: string) {
  const line = text.trim().toLowerCase().replace(/\s+/g, " ").replace(/\.$/, "");
  return negativeRenalReports.some((pattern) => pattern.exec(line)?.slice(1).every(isKidneySize));
}

const measuredFinding = /\b(?:collections?|sols?|structures?|(?<!body )mass(?:es)?|lesions?)\b/g;
const unsizedFinding = new RegExp(`${cystFinding.source}|${measuredFinding.source}`, "g");
const anatomicalStructure =
  /\b(?:vascular|hilar|pelvicalyceal|bony|adjacent|surrounding|midline|sinus) $/;
const findingBreak =
  /;|\b(?:but|however|although|though)\b|,(?= ?(?:(?:an?|there is|shows)\b|\d|[^,;]*\d ?[mc]m\b))|\band (?=an?\b)|$/g;
const organSubject = new RegExp(
  `^(?:the )?(?:visuali[sz]ed )?(?:normal )?(?:${side} )?${sites.source}` +
    String.raw`(?! (?:outline|margin|contour|wall|capsule)s?\b)`,
);
const sizeEnd = new RegExp(String.raw`\bwhile\b|${sites.source}`);
const followingKidneySize = new RegExp(
  String.raw`(?:[,;] |\b(?:and|while) )(?:the )?(?:${side} )?kidney measures (${cystMeasurement})\b`,
  "g",
);
const separateOrganSize = new RegExp(
  String.raw`(?:^|[,;] |\b(?:and|while) )(?:the )?(?:${side} )?${organMeasurement.source}` +
    String.raw`(?=, ?\d|[;)]|,? (?:and|with|shows?|in size|in length)\b)`,
  "g",
);
const findingSize = new RegExp(
  String.raw`^(?:[-•] ?)?(?:it measures|they measure|measures|(?:it is )?measuring|` +
    String.raw`its size is|size(?: is)?|the largest(?: 1)? measures):? ?` +
    String.raw`(?:appx |${qualifier})(?:[-~] ?)?(?=\d)`,
);
const printedSize = /\d ?[mc]m\b/;
const persistentFinding =
  /\b(?:no (?:significant |interval )?change|(?:not|partially) resolved)\b/g;
const absentFinding =
  /^(?:(?:: ?| (?:(?:is|are) )?)(?:nil|absent|not (?:seen|present|identified|detected))| (?:is|are|appears?) (?:normal|clear|unremarkable|free|preserved|within normal limits))\b/;
const resolvedFinding =
  /^ (?:(?:in|at|of|within) (?:(?!(?:not|partly|partially)\b)[a-z-]+ ){1,6})?(?:(?:is|are|has|have) )?(?:no longer|(?:completely )?resolved)\b/;
const partlyOrFullyResolved =
  /^ (?:(?:in|at|of|within) (?:(?!(?:not|partially)\b)[a-z-]+ ){1,6})?(?:(?:is|are|has|have) )?(?:no longer|(?:completely )?resolved)\b/;

/** A finding can have several sentences of description before its dimensions. */
function hasLargeReportedFinding(text: string) {
  if (hasOnlyNegativeRenalList(text)) return false;
  let pending = false;
  let allowLargest = false;
  const normalized = text.replace(/\b(approx|appx|rt|lt|meas|max|dia|diam)\./gi, "$1");
  const joined = normalized.replace(/(?:\r?\n[ \t]*)+/g, (run, offset: number) =>
    /[a-z\d]/.test(normalized[offset + run.length] ?? "") ? " " : run,
  );
  if (joined !== normalized && hasLargeReportedFinding(joined)) return true;
  const unwrapped = normalized.replace(/\b(structure measuring)\r?\n[ \t]*(?=\d)/gi, "$1 ");
  if (unwrapped !== normalized && hasLargeReportedFinding(unwrapped)) return true;
  for (const sentence of sentencesOf([normalized])) {
    const digits = writtenSizesToDigits(sentence).replace(sharedUnit, "$1$2");
    const sized = printedSize.test(digits);
    if (pending) {
      const size = findingSize.exec(digits);
      if (size && (allowLargest || !size[0].includes("the largest"))) {
        if (largestMm(digits.split(sizeEnd, 1)[0]!) >= cystLimit) return true;
      }
      const detail = /\b(?:walls?|septum|septa)\b/.test(digits);
      const compression = /^(?:the )?renal parenchyma is compressed\.?$/.test(digits);
      const newSubject = organSubject.test(digits) || otherClear.test(digits);
      pending = compression || (!newSubject && (!sized || detail));
    }

    let start = 0;
    const found: number[] = [];
    let done = false;
    for (const separator of digits.matchAll(findingBreak)) {
      const part = digits.slice(start, separator.index);
      for (const noun of part.matchAll(sized ? measuredFinding : unsizedFinding)) {
        const before = part.slice(0, noun.index);
        if (noun[0] === "structures" && anatomicalStructure.test(before)) continue;
        const lossOfStructure = noun[0] === "structure" && /\bloss of normal $/.test(before);
        if (
          noun[0] === "structure" &&
          !lossOfStructure &&
          /\bnormal (?:in )?(?:(?:size|shape|position|echotexture|echogenicity|contour|outline)(?:, (?:and )?| and ))*$/.test(
            before,
          )
        ) {
          continue;
        }
        const prefix = before.replace(persistentFinding, "");
        if (negation.test(prefix) || linkOnlyNegation.test(prefix)) continue;
        const after = part.slice(noun.index + noun[0].length);
        if (absentFinding.test(after) || resolvedFinding.test(after)) continue;
        if (!sized) allowLargest = !!noun[0].match(measuredFinding);
        done = !sized || !(lossOfStructure || partlyOrFullyResolved.test(after));
        if (done || !found.length) found.push(start + noun.index);
        if (done) break;
      }
      if (done) break;
      start = separator.index + separator[0].length;
    }
    if (!sized) {
      if (found.length) pending = true;
      continue;
    }
    for (const finding of found) {
      const before = digits.slice(0, finding).replace(separateOrganSize, " ");
      const after = digits
        .slice(finding)
        .replace(followingKidneySize, (match, size) => (isKidneySize(size) ? " " : match));
      if (largestMm(before + after) >= cystLimit) return true;
    }
  }
  return false;
}

const guardWrap = String.raw`[ \t\r]{0,32}\n[ \t\r\n]{0,32}`;
const wrappedFindingSize = new RegExp(
  String.raw`\b(anechoic collections? (?:measuring|measures)|structures? (?:of|measures))${guardWrap}`,
  "gi",
);
const wrappedMeasurement = new RegExp(String.raw`\b(it measures)${guardWrap}(?=\d)`, "gi");
const wrappedStructure = new RegExp(
  String.raw`\b(loss of normal)${guardWrap}(?=structure\b)`,
  "gi",
);
const incompleteResolution =
  /\b(?:incompletely|nearly|mostly|almost(?: completely)?|partly|partially) resolved\b/;
const resolutionSubject = /\b(?:collections?|structures?|ha?ematomas?|cysts?|lesions?)\b/;
const damagedStructure =
  /\b(?:(?:loss|distortion) of (?:the )?|lost (?:(?:its|the) )?)normal structure\b/;
const wrappedNegation = new RegExp(
  String.raw`(?:^|(?<=\. ))([ \t]{0,32}there is no)${guardWrap}(?=${damagedStructure.source})`,
  "gim",
);
const compressedCortex = /^(?:the )?(?:(?:right|left) )?renal cortex is compressed\.?$/;
const normalKidneyStructure = new RegExp(
  String.raw`^(?:the )?(?:${side} )?kidney (?:with|of) normal structure measures ${qualifier}${cystMeasurement}\.?$`,
);
const sizedStructure = String.raw`\bstructures? (?:of|measures) ${qualifier}${cystMeasurement}\b`;
const sizedCollection = String.raw`\banechoic collections? measuring ${qualifier}${cystMeasurement}\b`;
const sizedGuardFinding = String.raw`(?:anechoic )?${sizedStructure}|${sizedCollection}`;
const structureSizes = new RegExp(sizedStructure, "g");
const wrappedFindingSizes = new RegExp(sizedGuardFinding, "g");
const secondCollectionSize = new RegExp(
  String.raw`\band (?:another|the second|a(?: second| new)?) (?:(?:anechoic )?collection (?:of|measures|measuring) ` +
    String.raw`${qualifier}${cystMeasurement}|${cystMeasurement} (?:anechoic )?collection)\b`,
  "g",
);
const partialFindingSize = new RegExp(
  String.raw`\b(?:${cystMeasurement} (?:${side} )?(?:renal )?(?:anechoic )?${resolutionSubject.source}|` +
    String.raw`${resolutionSubject.source} (?:of|measuring) ${qualifier}${cystMeasurement})\b`,
  "g",
);
const measuredAxis = String.raw`${qualifier}${cystMeasurement}\b(?: in ${axis}\b)?`;
const measuredAxes = String.raw`${measuredAxis}(?:(?:, (?:and )?| and )${measuredAxis})*`;
const residualVerb = String.raw`^,? (?:(?:and )?(?:now )?|but still )measur(?:es|ing) `;
const residualSize = new RegExp(residualVerb + measuredAxis);
const namedKidney = String.raw`(?:the )?(?:${side} )?kidney`;
const kidneySubject = String.raw`${namedKidney} (?:has|shows|with)`;
const kidneyLocation = String.raw`(?: is(?: seen)?)? in (?:the )?${side} kidney`;
const singleFinding =
  String.raw`(?:(?:the|an?) )?(?:previously seen )?(?:${cystMeasurement} )?` +
  String.raw`(?:${side} )?(?:renal )?(?:anechoic )?${resolutionSubject.source}`;
const findingDescription = String.raw`${singleFinding}(?: (?:of|measuring) ${qualifier}${cystMeasurement})?`;
const damageDescription = String.raw`(?:${findingDescription} with )?${damagedStructure.source}`;
const historicalDamage = new RegExp(
  String.raw`^history of ${damageDescription}(?:${kidneyLocation})?\.?$`,
);
const clearedFinding = new RegExp(
  String.raw`^(?:${findingDescription}|${damageDescription})(?:${kidneyLocation})? ` +
    String.raw`(?:(?:has|have|is|are) (?:now )?(?:fully |completely )?resolved|` +
    String.raw`(?:is|are|was|were) (?:absent|(?:not|no longer) (?:seen|present|identified|detected|visible)))\.?$`,
);
const negatedFinding = new RegExp(
  String.raw`^(?:(?:there is )?no|${namedKidney} (?:has (?:no|not)|shows no|with no)) ` +
    String.raw`(?:(?:${findingDescription} or )?${damagedStructure.source}|${sizedGuardFinding})` +
    String.raw`(?:${kidneyLocation}| is seen)?\.?$`,
);
const locatedDamage = new RegExp(
  String.raw`^(?:${kidneySubject} ${damagedStructure.source}|(?:there is )?${damageDescription}${kidneyLocation})\.?$`,
);
const locatedSize = new RegExp(
  String.raw`^(?:(?:the|an?) )?(?:${side} (?:renal )?)?(?:${sizedGuardFinding})(?:${kidneyLocation})?\.?$`,
);
const singlePartialSubject = new RegExp(
  String.raw`^${findingDescription}(?:${kidneyLocation})? (?:has|have|is|are)(?: now)?(?: only)? $`,
);
const completeResidual = new RegExp(
  String.raw`${residualVerb}${measuredAxes}(?:${kidneyLocation})?\.?$`,
);
const currentResidual = /^,? (?:and )?now\b/;
const completeContinuation = new RegExp(String.raw`^it measures ${measuredAxes}\.?$`);

function hasGuardSize(text: string, sizes: RegExp) {
  for (const [size] of text.matchAll(sizes)) {
    if (largestMm(size) >= cystLimit) return true;
  }
  return false;
}

function blocksCystSettlement(text: string | null | undefined, oppositeSide: string | undefined) {
  if (!text || !/\b(?:structures?|measur(?:es|ing)|compressed|resolved)\b/i.test(text))
    return false;
  const sizesJoined = text.replace(wrappedFindingSize, (_, phrase: string) => {
    return phrase.replace(/^(anechoic collections?) measures$/i, "$1 measuring") + " ";
  });
  const joinedSize = sizesJoined !== text;
  const normalized = sizesJoined
    .replace(wrappedMeasurement, "$1 ")
    .replace(wrappedStructure, "$1 ")
    .replace(wrappedNegation, "$1 ");
  let pendingOpposite: boolean | undefined;

  for (const sentence of sentencesOf([normalized])) {
    const digits = writtenSizesToDigits(sentence);
    if (
      pendingOpposite !== undefined &&
      nextSize.test(digits) &&
      largestMm(digits) >= cystLimit &&
      (!pendingOpposite || !completeContinuation.test(digits))
    ) {
      return true;
    }
    pendingOpposite = undefined;
    for (const part of digits.split(";")) {
      const clause = part.trim();
      const directions = sides(clause, []);
      const mixedSides = directions.length > 1;
      const opposite = directions.length === 1 && directions[0] === oppositeSide;
      pendingOpposite = compressedCortex.test(clause) ? opposite : undefined;
      if (
        !mixedSides &&
        (historicalDamage.test(clause) ||
          clearedFinding.test(clause) ||
          negatedFinding.test(clause))
      ) {
        continue;
      }

      if (damagedStructure.test(clause) && !(opposite && locatedDamage.test(clause))) return true;

      if (
        hasGuardSize(clause, joinedSize ? wrappedFindingSizes : structureSizes) &&
        (mixedSides || !normalKidneyStructure.test(clause)) &&
        !(opposite && locatedSize.test(clause))
      ) {
        return true;
      }

      const partial = incompleteResolution.exec(clause);
      if (!partial) continue;
      const before = clause.slice(0, partial.index);
      if (!resolutionSubject.test(before)) continue;
      const residual = clause.slice(partial.index + partial[0].length);
      const current = residualSize.test(residual);
      const singleSubject = singlePartialSubject.test(before);
      const completeSize = current && completeResidual.test(residual);
      const oppositeFinding = opposite && singleSubject && (completeSize || /^\.?$/.test(residual));
      const replacedPrior =
        !mixedSides &&
        completeSize &&
        singleSubject &&
        /^(?:the )?previously seen\b/.test(before) &&
        currentResidual.test(residual);
      if (
        !oppositeFinding &&
        ((!replacedPrior && hasGuardSize(before, partialFindingSize)) ||
          (current && largestMm(residual) >= cystLimit))
      ) {
        return true;
      }
      if (hasGuardSize(residual, secondCollectionSize)) return true;
      pendingOpposite = oppositeFinding;
    }
  }
  return false;
}

const currentStructureLoss = new RegExp(
  String.raw`^${kidneySubject} (?:a )?loss of its normal structure\.?$`,
);
const assertedStructureLoss = new RegExp(
  String.raw`^(?:${kidneySubject} (?:a )?loss of normal structure|` +
    String.raw`${namedKidney} has lost normal structure|` +
    String.raw`(?:there is )?(?:a )?loss of normal structure(?:${kidneyLocation})?)\.?$`,
);
const haematomaLocation = String.raw` in (?:the )?${side} kidney`;
const currentRenalHaematoma = new RegExp(
  String.raw`^(?:the |an? )?(?:(${cystMeasurement}) )?(?:${side} renal )?ha?ematoma` +
    String.raw`(?:${haematomaLocation})? (?:has (?:only )?partially resolved|` +
    String.raw`remains(?: visible)?|persists|is still seen|still measures (${measuredAxis}))` +
    String.raw`(?:${haematomaLocation})?\.?$`,
);

const mixedFindingBreak = new RegExp(
  String.raw`,(?! ?(?:in|within|on|arising|originating|measur(?:es|ing)|previously|formerly|` +
    String.raw`now|that|which|is|are|was|were|has|have)\b) ?|` +
    String.raw`\b(?:with|while|whilst|although|though|whereas|where|when|despite) |` +
    String.raw`\band (?!(?:is|are|has|have|still|remains?|persists?|unchanged)\b)`,
);
const mixedBetween = /\b(between [a-z /-]{1,100}?) and (?!an? |another |\d)/g;
const mixedSide = String.raw`(?:r ?/ ?l|l ?/ ?r|${side}|[lr])`;
const mixedKidneySubject = new RegExp(
  String.raw`^(?:the )?(?:(${mixedSide}) )?kidneys?(?::| ` +
    String.raw`(?:has|have|shows?|with|measures?|demonstrates?|reveals?)\b|` +
    String.raw` (?:is )?${qualifier}(?=\d)|$)`,
);
const mixedFindingNoun = `(?:${measuredFinding.source}|${resolutionSubject.source})`;
const mixedKidneyOwner = new RegExp(
  String.raw`\b(?:(${mixedSide})(?:[- ]sided)? )?(?:kidneys?|renal|perinephric|perirenal|` +
    String.raw`(?:upper|mid(?:dle)?|lower) pole)\b`,
  "g",
);
const mixedLocationSide = new RegExp(String.raw`\bon (?:the )?(${mixedSide})\b`, "g");
const mixedRegion = /^(?:abdomen|pelvis|kub|chest|echo|neck|head|whole body|limb)$/;
const mixedNeighbor = new RegExp(
  String.raw`\b(?:abutting|adjacent to|near|next to|close to|` +
    String.raw`(?:extending|protruding) (?:to|towards?)|displacing|compressing|touching|` +
    String.raw`indenting|resting on|bordering|(?:anterior|posterior|inferior|superior|medial|` +
    String.raw`lateral) to|along(?:side)?|contacting|pushing|between) (?:(?!\b(?:arising|` +
    String.raw`originating|is|are|has|have|seen|noted|measur(?:es|ing))\b)[^.!?])*`,
  "g",
);
const mixedFindingModifiers =
  String.raw`(?:(?!\b(?:no|not|without|negative|free|normal|or|nor|in|is|are|of|` +
  String.raw`measur(?:es|ing)|near|abutting|adjacent|prior|previous|history)\b|` +
  String.raw`\bstill\b(?! (?:visible|present)\b))[a-z "/-]){0,100}?`;
const mixedFinding = new RegExp(
  String.raw`^(?:there (?:is|are) )?${mixedFindingModifiers}(?:\b${qualifier}` +
    `(${cystMeasurement}) ${mixedFindingModifiers})?(${mixedFindingNoun})(?: ${mixedFindingNoun})?`,
);
const mixedTrailingSize = new RegExp(
  String.raw`\b(?:(still measures)|of|measur(?:es|ing)) ${qualifier}(${cystMeasurement})\b`,
);
const mixedHistory = /\b(?:previously|formerly|on (?:the )?(?:prior|previous|earlier))\b/;
const mixedVisibility = "seen|present|identified|detected|visible|visuali[sz]ed|evident";
const mixedEnding = new RegExp(
  String.raw`(?:^(?:,? (?:that |which |now )?)|, (?:now )?|` +
    String.raw`(?<=\b(?:kidneys?|pole|${mixedSide})|\d ?[mc]m) |` +
    String.raw`\b(?:is|are|was|were|has|have) (?:now )?)` +
    String.raw`(?:absent|(?:fully |completely )?(?:resolved|disappeared|cleared))\b|` +
    String.raw`\b(?:not|no longer) (?:${mixedVisibility})\b`,
);
const mixedPersistence = /\b(?:still|remains?|persists?|unchanged)\b/;
const mixedHaematoma = /\bha?ematomas?\b/;

function hasMixedRenalOwner(
  part: string,
  subject: string | undefined,
  oppositeSide: string | undefined,
) {
  const oppositeLabel = oppositeSide === "left" ? /^(?:l|lt|left)$/ : /^(?:r|rt|right)$/;
  const opposite = (direction = "") => oppositeSide !== undefined && oppositeLabel.test(direction);
  const owner = part.replace(mixedNeighbor, " ");
  const kidneys = [...owner.matchAll(mixedKidneyOwner)];
  const directions = kidneys.flatMap(([, direction]) => direction ?? []);
  if (kidneys.length) {
    for (const [, direction] of owner.matchAll(mixedLocationSide)) directions.push(direction!);
  }
  if (directions.length) return directions.some((direction) => !opposite(direction));
  if (kidneys.some(([marker]) => !marker.endsWith(" pole"))) return !opposite(subject);
  const otherOrgan =
    /\bpsoas\b/.test(owner) ||
    sitesOf(owner).some(({ site }) => site !== "kidney" && !mixedRegion.test(site));
  return !otherOrgan && !opposite(subject);
}

/** A negation or a resolution can belong to an earlier finding in the same sentence. */
function hasMixedRenalFinding(clause: string, oppositeSide: string | undefined) {
  if (!mixedFindingBreak.test(clause)) return false;
  let subject: string | undefined;
  let denied = false;
  let resolving = false;
  const digits = writtenSizesToDigits(
    clause
      .replace(/\bextending into\b/g, "extending to")
      .replace(/\b(?:left and right|right and left)\b/g, "both")
      .replace(mixedBetween, "$1 / "),
  );
  for (const fragment of digits.split(mixedFindingBreak)) {
    const part = fragment.trim();
    const named = mixedKidneySubject.exec(part);
    if (named) subject = named[1];
    const finding = mixedFinding.exec(part);
    const after = finding ? part.slice(finding[0].length) : "";
    if (finding && (denied || (resolving && mixedHaematoma.test(finding[2]!)))) {
      const measured = mixedTrailingSize.exec(after);
      const historical = mixedHistory.exec(after);
      const ended = mixedEnding.exec(after);
      const persists = mixedPersistence.test(after);
      const priorSize =
        historical && measured && historical.index <= measured.index + measured[0].length + 1;
      const trailing = priorSize && !persists ? undefined : measured;
      const size = trailing?.[1] ? trailing[2] : (finding[1] ?? trailing?.[2]);
      const priorEnding = historical && ended && historical.index >= ended.index + ended[0].length;
      if (
        size &&
        largestMm(size) >= cystLimit &&
        (!ended || priorEnding || persists) &&
        hasMixedRenalOwner(part, subject, oppositeSide)
      ) {
        return true;
      }
    }
    resolving ||=
      incompleteResolution.test(after) ||
      (mixedHaematoma.test(part) && /\bresolv(?:ed|ing)\b/.test(part));
    denied ||= negation.test(part);
  }
  return false;
}

function hasRenalCystConflict(text: string | null | undefined, oppositeSide: string | undefined) {
  if (!text) return false;
  const sentences = sentencesOf([text.toLowerCase().replace(/\s+/g, " ")]);
  for (const sentence of sentences) {
    for (const part of sentence.split(/;|\bbut\b(?! (?:is|are|has|have)\b)/)) {
      const clause = part.trim();
      if (hasMixedRenalFinding(clause, oppositeSide)) return true;
      if (!assertedStructureLoss.test(clause)) continue;
      const directions = sides(clause, []);
      if (directions.length !== 1 || directions[0] !== oppositeSide) return true;
    }
  }
  return false;
}

function hasUnresolvedRenalFinding(
  text: string | null | undefined,
  oppositeSide: string | undefined,
) {
  if (!text) return false;
  const sentences = sentencesOf([text.toLowerCase().replace(/\s+/g, " ")]);
  for (const [index, sentence] of sentences.entries()) {
    const next = sentences[index + 1];
    const clauses = sentence.split(/;|\bbut\b/);
    for (const [position, part] of clauses.entries()) {
      const clause = part.trim();
      const directions = sides(clause, []);
      if (directions.length === 1 && directions[0] === oppositeSide) continue;
      if (currentStructureLoss.test(clause)) return true;

      const haematoma = currentRenalHaematoma.exec(clause);
      const size = haematoma?.[2] ?? haematoma?.[1];
      if (size && directions.length && largestMm(size) >= cystLimit) return true;
      if (
        position === clauses.length - 1 &&
        compressedCortex.test(clause) &&
        next &&
        completeContinuation.test(next) &&
        largestMm(next) >= cystLimit
      ) {
        return true;
      }
    }
  }
  return false;
}

function firstFindingEnd(sentence: string, pattern: RegExp) {
  let start = 0;
  for (const separator of sentence.matchAll(/;|\b(?:but|however)\b|$/gi)) {
    const part = sentence.slice(start, separator.index);
    const finding = pattern.exec(part);
    let status =
      pattern === widePairedFinding ? part.replace(/are normal in size and /i, "") : part;
    if (pattern === focusOrArea) status = part.replace(/\b(?:is|are) normal in size and /gi, "");
    if (finding && !/\b(?:unremarkable|normal|(?:is|are|appears?) clear)\b/i.test(status)) {
      const end = finding.index + finding[0].length;
      const prefix = part.slice(0, end);
      if (!negation.test(prefix) && !linkOnlyNegation.test(prefix)) return start + end;
    }
    start = separator.index + separator[0].length;
  }
  return Infinity;
}

/** Each pattern needs its own walk because an earlier match can move the size boundary. */
function referencedCystCandidates(
  text: string,
  says: RegExp,
  limit: number,
  pattern: RegExp,
  cystAlert: boolean,
) {
  function hasLargeSize(value: string) {
    return value.length > 0 && largestMm(writtenSizesToDigits(value)) >= limit;
  }

  function hasLargeReference(words: string, reference = pattern) {
    const digits = writtenSizesToDigits(words);
    for (const match of digits.matchAll(reference)) {
      const [, phrase = "", unit] = match;
      const sizes = unit
        ? phrase.replace(/(\d)(?=,| and )/g, "$1" + unit)
        : phrase.replace(/(\d) to /, "$1x");
      if (largestMm(sizes) < limit) continue;
      if (reference === priorCystReference && /^\d/.test(phrase)) {
        const prefix = digits.slice(Math.max(0, match.index - 80), match.index);
        if (organBeforeSize.test(prefix)) continue;
        if (organLabel.test(prefix) && standaloneSize.test(phrase)) continue;
      }
      return true;
    }
    return false;
  }

  const normalized = text.replace(/\b(seg|max|dia|diam)\./gi, "$1");
  const organs = new Set<string>();
  const candidateSites = new Set<string>();
  const countedSites = new Set<string>();
  const found = new Set(["cyst"]);
  const candidates = [];
  let namedCyst = false;
  let previous: string[] = [];
  let needsNext = false;
  let hasEquipment = false;
  let hasPairedOrgan = false;
  let nounEnd = Infinity;
  let measuredPair = false;
  let findingEnd = Infinity;
  let wideFindingEnd = Infinity;
  for (const raw of normalized.split(/(?<=\.)\s+|;\s*/)) {
    const sentence = raw.replace(/\s+/g, " ");
    const previousEquipment = hasEquipment;
    const previousPairedOrgan = hasPairedOrgan;
    const previousFinding = nounEnd !== Infinity;
    const digits =
      cystAlert && pattern === describedCystReference ? writtenSizesToDigits(sentence) : "";
    if (pattern === describedCystReference) {
      nounEnd = focusOrArea.test(digits) ? firstFindingEnd(digits, focusOrArea) : Infinity;
      hasEquipment = equipment.test(sentence);
      hasPairedOrgan = pairedOrgan.test(sentence) && !says.test(sentence);
      if (pairedOrganSize.test(sentence)) {
        measuredPair = true;
        findingEnd = Infinity;
        wideFindingEnd = Infinity;
      } else {
        if (cystAlert && !namedCyst && measuredPair) {
          for (const clause of sentence.split(/\b(?:but|however|although|though)\b|[;:]/i)) {
            const finding = /\b(?:focus|foci|areas?)\b/i.exec(clause);
            if (finding && !negation.test(clause.slice(0, finding.index))) {
              measuredPair = false;
              break;
            }
          }
        }
        findingEnd = findingEnd === Infinity ? firstFindingEnd(sentence, pairedFinding) : 0;
        wideFindingEnd =
          wideFindingEnd === Infinity ? firstFindingEnd(sentence, widePairedFinding) : 0;
      }
    }
    if (!(raw.includes("\n") && says.test(raw)) && clearUnit(sentence)) continue;
    let start = 0;
    if (!namedCyst) {
      const cyst = says.exec(sentence);
      if (cyst) {
        start = cyst.index + cyst[0].length;
        namedCyst = true;
      } else if (!(cystAlert && pattern === describedCystReference)) {
        continue;
      }
    }
    const named = sitesOf(
      sentence
        .replace(/\b(?:(?:right|left|caudate) lobe|seg(?:ment)? (?:[ivx]+|\d)[ab]?)\b/gi, "liver")
        .replace(/\bmyometrium\b/gi, "uterus")
        .replace(/\blower pole\b/gi, "kidney"),
    );
    if (named.length && (needsNext || (organs.size && /^ ?(?:it|they|these)\b/i.test(sentence)))) {
      for (const { site } of named) organs.add(site);
      needsNext = false;
    }
    const rest = sentence.slice(start);
    const context = named.length ? [...new Set(named.map(({ site }) => site))] : previous;
    if (pattern === describedCystReference) {
      previous = context;
      if (
        !named.length &&
        (hasEquipment || (previousEquipment && !/\b(?:seen|noted|visuali[sz]ed)\b/i.test(sentence)))
      ) {
        continue;
      }
      const paired =
        hasPairedOrgan ||
        (previousPairedOrgan && !says.test(sentence)) ||
        (!namedCyst && measuredPair);
      const rewrite =
        (boundary: number, source = rest) =>
        (match: string, direction: string | undefined, index: number) => {
          if (paired && direction && start + index < boundary) {
            const end = index + match.length;
            const following = writtenSizesToDigits(source.slice(end, end + 160));
            if (!locatedFinding.test(following)) return match;
          }
          return match + "s";
        };
      let large = false;
      if (namedCyst) {
        const original = rest
          .replace(originalOne, (match, direction) => (paired && direction ? match : match + "s"))
          .replace(sizedOne, "$&s");
        const words = rest.replace(measuredOne, rewrite(findingEnd)).replace(sizedOne, "$&s");
        large = hasLargeReference(original) || (words !== original && hasLargeReference(words));
        if (!large && wideFindingEnd !== findingEnd) {
          const wide = rest.replace(measuredOne, rewrite(wideFindingEnd)).replace(sizedOne, "$&s");
          large = wide !== original && wide !== words && hasLargeReference(wide);
        }
      }
      if (!large && cystAlert) {
        const priorText =
          raw.includes(":") && raw.includes("\n")
            ? raw
                .replace(/\s+/g, (space) => (space.includes("\n") ? "\n" : " "))
                .slice(start)
                .replace(sizeAtLineEnd, "$1, ")
                .replace(/\n/g, " ")
            : rest;
        const rewritePrior = rewrite(wideFindingEnd, priorText);
        let measuredOneWithoutSide = false;
        const prior = priorText
          .replace(priorMeasuredOne, (match, direction: string | undefined, index: number) => {
            if (!direction) measuredOneWithoutSide = true;
            if (measuredOneWithoutSide && direction?.toLowerCase() === "other ") return match + "s";
            return rewritePrior(match, direction, index);
          })
          .replace(wrappedSize, "$1")
          .replace(/\b(\d{1,6}) \(\1\)(?= ?[mc]m\b)/gi, "$1")
          .replace(priorSizedOne, "$&s");
        large = hasLargeReference(prior, priorCystReference);
        if (!large && previousFinding) {
          const pair = secondFinding.exec(digits);
          if (pair) large = largestMm(pair[0]) >= limit;
        }
        if (!large && nounEnd !== Infinity) {
          for (const match of digits.matchAll(largestFinding)) {
            if (match.index >= nounEnd && largestMm(match[0]) >= limit) large = true;
          }
        }
        if (!large && digits.includes(":")) {
          for (const match of digits.matchAll(anechoicLabel)) {
            if (largestMm(match[0]) >= limit) large = true;
          }
        }
        if (countedMore.test(digits)) {
          for (const site of context) countedSites.add(site);
        }
        if (!large && countedSites.size && context.some((site) => countedSites.has(site))) {
          large = largestMm(digits) >= limit;
        }
      }
      if (large) {
        candidates.push({ sentence, found });
        for (const site of context) candidateSites.add(site);
      }
      continue;
    }
    const reference = pattern.exec(rest);
    let sizeText = context.some((site) => organs.has(site)) ? sentence : "";
    let extended = "";
    if (reference) {
      for (const site of context) organs.add(site);
      needsNext = !named.length;
      if (!sizeText) {
        const prefix = rest.slice(0, reference.index);
        let part = 0;
        let afterOrgan = 0;
        for (const separator of prefix.matchAll(/,| and /gi)) {
          const next = separator.index + separator[0].length;
          const segment = prefix.slice(part, separator.index);
          if (sitesOf(segment).length && !/^\s*(?:an?|in|within)\b/i.test(segment)) {
            afterOrgan = next;
          }
          part = next;
        }
        sizeText = rest.slice(part);
        if (afterOrgan < part) extended = rest.slice(afterOrgan);
      }
    }
    const widest = extended || sizeText;
    if (
      hasLargeSize(sizeText) ||
      hasLargeSize(extended) ||
      (/,| and /i.test(widest) && widest.split(/,| and /i).some(hasLargeSize))
    ) {
      candidates.push({ sentence, found });
      for (const site of context) candidateSites.add(site);
    }
    previous = context;
  }
  for (const sentence of candidateSites) candidates.push({ sentence, found });
  return candidates;
}

/** Start at each line so a negation cannot hide a measurement on subsequent lines. */
function findingCandidates(text: string, cystAlert: boolean) {
  const normalized = text.replace(/\b(approx|appx|rt|lt|meas)\./gi, "$1");
  const variants = normalized === text ? [text] : [normalized, text];
  const candidates = sentencesOf(variants).map((sentence) => ({
    sentence,
    found: alertKeys([sentence]),
  }));
  for (const variant of variants) {
    const lines = variant
      .split("\n")
      .map((line) => line.trim())
      .filter(Boolean);
    for (let start = 0; start < lines.length; start++) {
      let joined = lines[start]!;
      for (let next = start + 1; next < lines.length && next <= start + 3; next++) {
        const line = lines[next]!;
        if (measuredOvarianCyst.test(lines[next - 1]!) && /^Uterus measures \d/.test(line)) break;
        if (measurementStart.test(line)) joined = joined.replace(/\.$/, "");
        joined += " " + line;
        for (const sentence of sentencesOf([joined])) {
          const found = new Set([...alertKeys([sentence])].filter((key) => sizedKeys.has(key)));
          if (found.size) candidates.push({ sentence, found });
        }
      }
    }

    const units = variant
      .split(/\n|(?<=\.)\s+/)
      .map((unit) => unit.trim())
      .filter(Boolean);
    for (const { key, says, minSizeMm } of studyAlertRules) {
      if (minSizeMm === undefined) continue;
      const emitted = new Map<number, string[]>();
      const run: string[] = [];
      let first: number | undefined;
      for (let i = 0; i <= units.length; i++) {
        const unit = units[i];
        const previous = units[i - 1];
        if (!unit || clearUnit(unit, previous)) {
          if (first !== undefined) {
            const text = run.slice(first).join(" ");
            if (!(largestMm(text) < minSizeMm) || /\d/.test(withoutSizes(text))) {
              candidates.push(...runCandidates(run, key));
              emitted.set(i, run.slice());
            }
          }
          run.length = 0;
          first = undefined;
          continue;
        }
        if (uterusAfterOvarianCyst(unit, previous)) continue;
        if (first === undefined) {
          if (previous?.endsWith(".")) run.length = 0;
          if (says.test(unit)) first = run.length;
        }
        run.push(unit);
      }

      const mentions = mentionSites(units, says);
      const wide: string[] = [];
      const named = new Map<string, Sites[number]>();
      let unknown = false;
      let firstWide: number | undefined;
      for (let i = 0; i <= units.length; i++) {
        const unit = units[i];
        const previous = units[i - 1];
        if (
          !unit ||
          (clearUnit(unit, previous) &&
            (firstWide === undefined ||
              (!unknown && covers([...named.values()], sitesOf(unit, sides(unit))))))
        ) {
          if (firstWide !== undefined) {
            const wideOrgans = new Set([...named.values()].map(({ site }) => site));
            candidates.push(
              ...wideCandidates(wide, firstWide, wideOrgans, key, minSizeMm, emitted.get(i)),
            );
          }
          wide.length = 0;
          firstWide = undefined;
          named.clear();
          unknown = false;
          continue;
        }
        if (uterusAfterOvarianCyst(unit, previous)) continue;
        if (firstWide === undefined && previous?.endsWith(".")) wide.length = 0;
        const mention = mentions.get(i);
        if (mention) {
          firstWide ??= wide.length;
          if (!mention.length) unknown = true;
          for (const site of mention) named.set(site.site + ":" + site.sides.join(","), site);
        }
        wide.push(unit);
      }
    }
  }
  const byPattern = new Map<RegExp, ReturnType<typeof referencedCystCandidates>>();
  let collapsed: string | undefined;
  function referenced(pattern: RegExp) {
    const cached = byPattern.get(pattern);
    if (cached) return cached;
    collapsed ??= normalized.replace(/\s+/g, " ");
    const gate = pattern === describedCystReference ? describedCystWords : pattern;
    if (
      !gate.test(collapsed) &&
      !(cystAlert && pattern === describedCystReference && /\bmore\b/i.test(collapsed))
    ) {
      byPattern.set(pattern, []);
      return [];
    }
    const matches = [];
    for (const { key, says, minSizeMm } of studyAlertRules) {
      if (key === "cyst" && minSizeMm !== undefined) {
        matches.push(...referencedCystCandidates(normalized, says, minSizeMm, pattern, cystAlert));
      }
    }
    byPattern.set(pattern, matches);
    return matches;
  }
  return { candidates, referenced };
}

function clearStatement(text: string, type: string | null) {
  return (
    resolved.test(text) ||
    absent.test(text) ||
    normalStudy.test(text) ||
    normalOrgans.test(text) ||
    otherClear.test(text) ||
    (type === "ecg" && /^normal sinus rhythm\.?$/.test(text)) ||
    (type === "x-ray" && /^normal chest (?:x-ray|radiograph)\.?$/.test(text))
  );
}

/** Another sentence can qualify the resolution or describe a second cyst anywhere in the report. */
export function cystGone(study: VisitStudy) {
  if (!adequateSample(study)) return false;
  const type = modality(study);
  let gone = false;
  for (const sentence of sentencesOf([study.impression, study.result, study.findings])) {
    const text = statement(sentence);
    if (/\bcysts?\b/.test(text) && goneCyst.test(writtenSizesToDigits(text))) gone = true;
    else if (!clearStatement(text, type)) return false;
  }
  return gone;
}

export function clearStudy(study: VisitStudy) {
  if (!adequateSample(study)) return false;
  const sentences = sentencesOf([study.impression, study.result]);
  if (!sentences.length) return false;
  const type = modality(study);
  return [...sentences, ...sentencesOf([study.findings])].every((sentence) =>
    clearStatement(statement(sentence), type),
  );
}

const exactTerms = new Set(["st_change", "atrial_arrhythmia", "heart_block"]);

type Scan = { visit: LaterVisit; match: VisitStudy };
type ScanSettlement = { settlement: Settlement; match: VisitStudy; alerts: string[] };
type ScanDay = {
  confirmed?: Scan & { earlier: string; later: string };
  blocksSettlement?: boolean;
  normal?: Scan;
};

/**
 * Checks whether the original report-order rule also settles the alert.
 *
 * @remarks
 * Scan dates can reverse the report order, so a normal scan could otherwise erase a confirmation.
 */
function reportOrderSettles(
  study: VisitStudy,
  keys: Set<string>,
  later: LaterVisit[],
  saysClear: (match: VisitStudy, sentences: string[]) => boolean,
  conflicts: (match: VisitStudy) => boolean,
) {
  for (const visit of later.toReversed()) {
    if (!visit.linked) continue;
    const kind = visit.studies.filter((other) => other.kind === study.kind);
    const match =
      visit.studies.find((other) => sameStudy(study, other)) ??
      (kind.length === 1 ? kind[0] : undefined);
    if (!match) continue;
    if (conflicts(match)) return false;
    const sentences = sentencesOf([match.impression, match.result]);
    if (!sentences.length) continue;
    const found = alertKeys(sentences);
    if (!found.size && saysClear(match, sentences)) return true;
    if ([...found].some((key) => keys.has(key))) return false;
  }
  return false;
}

function settleAlert(
  study: VisitStudy,
  current: Visit,
  later: LaterVisit[],
  cache: Map<string, ReturnType<typeof findingCandidates>>,
  references: readonly RegExp[],
): ScanSettlement | undefined {
  const texts = [study.result, study.impression];
  const sentences = sentencesOf(texts);
  const alerts = sentences.filter((sentence) => alertLine([sentence]));
  const printed = alerts.filter((sentence) => sentencesOf([sentence]).some(alertsAsPrinted));
  const quotable =
    printed.length || !sentences.some(alertsAsPrinted) ? [...printed, ...alerts] : [];
  const [line] = quotable;
  if (!line) return undefined;
  const keys = alertKeys(texts);
  const cystAlert = keys.has("cyst");
  const checkLargeFindings =
    cystAlert &&
    references.includes(measuredCystReference) &&
    !later.every((visit) => visit.studies.every(harmlessReport));
  const rules = [...keys];
  const wanted = wantedRegions(study, alerts);
  const fallback = sides(studyName(study));
  const sentenceSides = alerts.map((text) => (mixed.test(text) ? fallback : sides(text, fallback)));
  const alertSides = [...new Set(sentenceSides.flat())];
  const type = modality(study);
  const original = scanSites(study);
  let needsOriginalSites = false;
  const earlierRules = alerts.flatMap((text) => {
    const positive = alertKeys([text]);
    const joined = joinsSites.test(text);
    const sentence = statement(text);
    const named = sitesOf(sentence, fallback);
    if (!named.length && positive.has("consolidation")) {
      named.push(...sitesOf("lung", sides(sentence, fallback)));
    }
    const parsed = knownAlert(sentence);
    if (!parsed) needsOriginalSites = true;
    const organ = parsed && !joined && named.length > 0;
    const unknown =
      !parsed && (named.length ? joined : /\b(?:in|at|within|of the) \w+/i.test(text));
    let required = named;
    if (unknown) required = [];
    else if (mixed.test(text)) required = [...original, ...named];
    else if (!named.length) {
      required = original.map((site) => ({ ...site, sides: sides(text, site.sides) }));
    }
    return studyAlertRules
      .filter(({ key }) => positive.has(key))
      .map(({ key, says }) => {
        const terms = text.match(new RegExp(says.source, "gi")) ?? [];
        return {
          key,
          says,
          organ,
          plural: pluralFinding.test(text) || terms.length > 1,
          required,
          terms: exactTerms.has(key) ? terms : [],
        };
      });
  });
  const required = earlierRules.flatMap((rule) => rule.required);
  const organClear = (named: Sites) =>
    !keys.has("not_separate") &&
    earlierRules.every((rule) => rule.organ && covers(rule.required, named));

  function sameScan(match: VisitStudy) {
    return (
      original.length > 0 &&
      study.bodyRegion?.trim().toLowerCase() === match.bodyRegion?.trim().toLowerCase() &&
      alertSides.every((side) => fallback.includes(side))
    );
  }

  function overlapsAlert(sites: Sites) {
    return required.some(({ site, areas, sides }) =>
      sites.some(
        (other) =>
          (site === other.site || areas.includes(other.site) || other.areas.includes(site)) &&
          sides.some((side) => other.sides.includes(side)),
      ),
    );
  }

  /**
   * Checks for a finding at or above the cyst limit.
   *
   * @remarks
   * A small finding can share a sentence with the organ's own measurements.
   */
  function hasLargeFinding(text: string, relevant: boolean) {
    let context: Sites = [];
    let previousOrganSize = false;
    let finding = false;
    let unsized = false;
    const normalized = text
      .replace(/\b(rt|lt|approx)\./gi, "$1")
      .replace(/\b(measur(?:es?|ed|ing):?)[ \t]*\r?\n(?=[ \t]*\d)/gi, "$1 ");
    for (const sentence of sentencesOf([normalized])) {
      const named = sitesOf(sentence);
      const direction = sides(sentence, []);
      if (named.length) {
        const distinct = new Map(named.map((site) => [site.site + site.sides.join(), site]));
        context = [...distinct.values()];
      } else if (direction.length) {
        context = context.map((site) => ({ ...site, sides: direction }));
      }
      const digits = writtenSizesToDigits(sentence).replace(/(\d)(?=, *anechoic\b)/g, "$1 mm");
      let start = 0;
      const sizes = digits.replace(organMeasurement, (size, ...args: unknown[]) => {
        const index = args.at(-2) as number;
        const prefix = digits
          .slice(start, index)
          .split(/[,;]|\b(?:and|but|however|although|though)\b/)
          .at(-1)!;
        start = index + size.length;
        if (!previousOrganSize && /^other\b/i.test(size)) return size;
        const noun = cystFinding.exec(prefix);
        if (noun && /\b(?:in|on|at|of|within)\b/.test(prefix.slice(noun.index))) return size;
        return " ";
      });
      previousOrganSize = sizes !== digits;
      const followsUnsized = unsized;
      unsized = false;
      if (context.length ? !overlapsAlert(context) : !relevant) continue;
      if (followsUnsized) {
        const size = nextSize.exec(digits)?.[1];
        if (size && largestMm(size) >= cystLimit) {
          const kidney = context.length > 0 && context.every(({ site }) => site === "kidney");
          if (!kidney || !isKidneySize(size)) return true;
        }
      }
      if (normalOrgans.test(digits) && !digits.includes("in size")) finding = false;
      const clauses = digits.split(/[,;]|\b(?:but|however|although|though)\b/);
      const positive = clauses.some((part) => {
        const noun = cystFinding.exec(part);
        if (!noun) return false;
        const before = part.slice(0, noun.index);
        if (negation.test(before) || linkOnlyNegation.test(before)) return false;
        const after = part.slice(noun.index);
        if (/\b(?:not(?! show\b)|no longer|absent|resolved)\b/.test(after)) return false;
        return !/\b(?:is|are|appears?) (?:normal|clear|unremarkable|free)\b/.test(after);
      });
      if (positive) finding = true;
      else if (!finding || !/\b(?:largest|larger|ones?|other|more)\b/i.test(sentence)) continue;
      else if (equipment.test(digits) || cystFinding.test(digits)) continue;
      if (largestMm(sizes) >= cystLimit) return true;
      unsized = positive && largestMm(sizes) === 0;
    }
    return false;
  }

  function conflicts(match: VisitStudy) {
    const summaries = [match.impression, match.result].filter(
      (text): text is string => !!text && sizedSummary(text, cystAlert),
    );
    if (!match.findings && !summaries.length) return false;
    if (match.findings && match.findings.length > maxFindingsLength) return true;
    if (summaries.some((text) => text.length > maxFindingsLength)) return true;
    const scan = scanSites(match);
    const relevant = !scan.length || sameScan(match) || type === "ecg" || overlapsAlert(scan);
    if (cystAlert && relevant && match.findings && hasLargeReportedFinding(match.findings)) {
      return true;
    }
    function blocks(text: string, sizedOnly: boolean) {
      let analysis = cache.get(text);
      if (!analysis) {
        analysis = findingCandidates(text, cystAlert);
        cache.set(text, analysis);
      }
      const { candidates, referenced } = analysis;
      function blocksAlert({ sentence, found }: (typeof candidates)[number]) {
        if (!found.size) return false;
        if (sizedOnly && ![...found].some((key) => sizedKeys.has(key))) return false;
        return (
          relevant ||
          rules.some((key) => (!sizedOnly || sizedKeys.has(key)) && found.has(key)) ||
          overlapsAlert(sitesOf(sentence))
        );
      }
      return (
        candidates.some(blocksAlert) ||
        references.some((pattern) => referenced(pattern).some(blocksAlert))
      );
    }
    if (match.findings && blocks(match.findings, false)) return true;
    if (
      checkLargeFindings &&
      ((match.findings && hasLargeFinding(match.findings, relevant)) ||
        summaries.some((text) => hasLargeFinding(text, relevant)))
    ) {
      return true;
    }
    return summaries.some((text) => blocks(text, true));
  }

  /**
   * Checks whether the later study answers the earlier alert.
   *
   * @remarks
   * An unrecognised sentence may limit what the scan could show, so the alert stays open.
   */
  function saysClear(match: VisitStudy, sentences: string[]) {
    if (!adequateSample(match)) return false;
    if (modality(match) !== type || (type === null && match.kind !== study.kind)) return false;
    if (type !== "ecg") {
      if (earlierRules.some((rule) => !rule.required.length)) return false;
      const scan = scanSites(match);
      if (needsOriginalSites && !covers(original, scan)) return false;
      if (!covers(required, scan, "scan") && !sameScan(match)) return false;
    }
    if (match.findings && limitation.test(statement(match.findings))) return false;
    for (const text of sentencesOf([match.findings])) {
      const sentence = statement(text);
      if (absent.test(sentence) || resolved.test(sentence)) continue;
      if (earlierRules.some(({ says }) => says.test(sentence))) return false;
    }
    const gone = new Set<string>();
    const statements = sentences.map(statement);
    const organs = statements.filter((sentence) => normalOrgans.test(sentence));
    const allCovered = organs.every((sentence) => organClear(sitesOf(sentence)));
    let normal = organs.some(
      (sentence) => !sentence.includes(" in size") && organClear(sitesOf(sentence)),
    );
    for (const sentence of statements) {
      if (otherClear.test(sentence) || normalOrgans.test(sentence)) continue;
      if (type === "ecg" && /^normal sinus rhythm\.?$/.test(sentence)) continue;
      const verdict =
        normalStudy.test(sentence) ||
        (type === "x-ray" && /^normal chest (?:x-ray|radiograph)\.?$/.test(sentence));
      if (!verdict && !absent.test(sentence) && !resolved.test(sentence)) return false;

      const named = sitesOf(sentence, sides(sentence));
      const name = sentence.replace("x-ray", "x ray");
      const kind = modalityWords.find(([, words]) => words.test(name))?.[0];
      const bare = !named.length && !kind && !/\b(study|scan)\b/.test(sentence);
      if (bare && !allCovered) return false;
      if (verdict) {
        if (kind && kind !== type) return false;
        if (named.length && !covers(required, named, "scan")) return false;
        normal = true;
        continue;
      }
      const parts = sentence.split(/, | (?:or|and) (?!pelvis\b)/);
      const resolution = resolved.test(sentence);
      for (const { key, says, required, organ, plural, terms } of earlierRules) {
        if (!says.test(sentence)) continue;
        if (resolution && (alerts.length > 1 || (plural && /\b(has|is)\b/.test(sentence)))) {
          return false;
        }
        const matching = parts.filter((part) => says.test(part)).join(" ");
        const specific = sitesOf(matching, sides(sentence));
        const sites = specific.length ? specific : named;
        if (sites.length) {
          const scope = absent.test(sentence) ? "absent" : "scan";
          if (!organ) return false;
          if (!covers(required, sites, scope)) return false;
        } else {
          const covered = sides(matching, sides(sentence));
          if (!alertSides.every((side) => covered.includes(side))) return false;
        }
        if (!terms.every((term) => sentence.includes(term.toLowerCase()))) return false;
        gone.add(key);
      }
    }
    if (keys.has("not_separate") && (gone.has("mass") || gone.has("lesion"))) {
      const references = alerts.filter((alert) => alertKeys([alert]).has("not_separate"));
      const covered = references.every((alert) => {
        const match = separateFromFinding.exec(alert.toLowerCase());
        return match && (!match[1] || gone.has(match[1]));
      });
      if (covered) gone.add("not_separate");
    }
    return normal || gone.size === keys.size;
  }

  const earlierDate = studyDate(current, study);
  const days = new Map<string, ScanDay>();
  for (const visit of later) {
    if (!visit.linked) continue;
    for (const match of visit.studies) {
      const date = studyDate(visit, match);
      if (date < earlierDate || modality(match) !== type) continue;
      if (type === null && match.kind !== study.kind) continue;
      const sentences = sentencesOf([match.impression, match.result]);
      const conflict = conflicts(match);
      if (!sentences.length && !conflict) continue;
      const covered = regions(match);
      const scanSides = sides(studyName(match));
      const overlaps =
        type === "ecg" ||
        (wanted.some((key) => covered.has(key)) &&
          alertSides.some((side) => scanSides.includes(side)));
      const stated = alertKeys(sentences);
      const repeats = rules.some((key) => stated.has(key));
      if (stated.size && !conflict && !overlaps && !repeats) continue;
      const found = cystGone(match) ? new Set<string>() : stated;
      const day: ScanDay = days.get(date) ?? {};
      const earlier =
        overlaps &&
        repeats &&
        quotable.find(
          (sentence) =>
            !mixed.test(sentence) &&
            (type === "ecg" ||
              sides(sentence, fallback).some((side) => scanSides.includes(side))) &&
            [...alertKeys([sentence])].some((key) => found.has(key)),
        );
      if (earlier) {
        const earlierKeys = alertKeys([earlier]);
        const quote = sentences.find((sentence) =>
          [...alertKeys([sentence])].some((key) => earlierKeys.has(key)),
        )!;
        day.confirmed = { visit, match, earlier, later: quote };
      } else if (stated.size || conflict) {
        day.blocksSettlement = true;
      } else if (saysClear(match, sentences)) {
        day.normal = { visit, match };
      }
      days.set(date, day);
    }
  }

  let result: ScanSettlement | undefined;
  for (const date of [...days.keys()].sort()) {
    const day = days.get(date)!;
    if (!day.confirmed && day.blocksSettlement) {
      if (result?.settlement.state === "settled") result = undefined;
      continue;
    }
    const scan = day.confirmed ?? day.normal;
    if (!scan) continue;
    const { visit, match } = scan;
    const settlement: Settlement = {
      state: day.confirmed ? "confirmed" : "settled",
      reportId: visit.reportId,
      date,
      earlierDate,
      earlierLabName: studyLab(current, study),
      labName: studyLab(visit, match),
      earlier: day.confirmed?.earlier ?? line,
      later: day.confirmed?.later ?? answerLine(match, keys),
      subject: line,
      alertKeys: rules,
    };
    result = { settlement, match, alerts };
  }
  if (
    result?.settlement.state === "settled" &&
    !reportOrderSettles(study, keys, later, saysClear, conflicts)
  ) {
    return undefined;
  }
  return result;
}

function scored(visit: Visit, key: string) {
  const rows = isLabEcg(key)
    ? mergeEcg(visit.markers, visit.studies, visit.date).markers
    : visit.markers;
  return rows
    .filter(
      (row): row is VisitMarker & { value: number; status: FindingSeverity } =>
        row.markerKey === key && row.status !== null && row.value !== null,
    )
    .sort((a, b) => whiteCellRank(key, b) - whiteCellRank(key, a))[0];
}

function valueText(row: VisitMarker & { value: number; status: FindingSeverity }) {
  return `${withUnit(row.value, row.unit ?? "")} with ${row.status} status`;
}

/**
 * Checks the latest scored repeat of a marker.
 *
 * @remarks
 * Stored rows do not say why a number was unchecked, so a newer unchecked number prevents settlement.
 */
function settleMarker(
  key: string,
  current: Visit,
  later: LaterVisit[],
  typicalGap: number | null,
): Settlement | undefined {
  const before = scored(current, key);
  if (!before) return undefined;
  const inWindow = later.filter(({ date }) =>
    repeatsMarker(daysBetween(current.date, date), before.status, typicalGap),
  );
  const repeat = inWindow
    .flatMap((visit) => {
      const row = scored(visit, key);
      return row ? [{ visit, row }] : [];
    })
    .at(-1);
  if (!repeat) return undefined;
  const { visit, row } = repeat;
  const lowersRisk = before.status === "risk" && row.status === "watch";
  if (
    (row.status === "optimal" || lowersRisk) &&
    later
      .slice(later.indexOf(visit) + 1)
      .some(({ markers }) => markers.some((m) => heldCountKey(m) === key))
  ) {
    return undefined;
  }
  if (
    row.status === "optimal" &&
    inWindow
      .slice(inWindow.indexOf(visit) + 1)
      .some(({ markers }) =>
        markers.some((m) => m.markerKey === key && m.value !== null && m.status === null),
      )
  ) {
    return undefined;
  }
  return {
    state: row.status === "optimal" ? "settled" : "confirmed",
    reportId: visit.reportId,
    date: visit.date,
    earlierDate: current.date,
    earlierLabName: current.labName,
    labName: visit.labName,
    earlier: valueText(before),
    later: valueText(row),
    subject: names.get(key) ?? key,
    alertKeys: [],
    markerKey: key,
    severity: row.status,
  };
}

function baseScanSettlement(study: VisitStudy, current: Visit, later: LaterVisit[]) {
  const cache = new Map<string, ReturnType<typeof findingCandidates>>();
  const original = settleAlert(study, current, later, cache, [cystReference]);
  if (original?.settlement.state !== "settled") return original;
  const reviewed = settleAlert(study, current, later, cache, [
    cystReference,
    measuredCystReference,
  ]);
  if (reviewed?.settlement.state !== "settled") return undefined;
  if (![...cache.values()].some(({ referenced }) => referenced(describedCystReference).length)) {
    return original;
  }
  const described = settleAlert(study, current, later, cache, [
    cystReference,
    measuredCystReference,
    describedCystReference,
  ]);
  return described?.settlement.state === "settled" ? original : undefined;
}

/**
 * Tells whether a later report settles or confirms one finding of this visit, or undefined when none speaks to it.
 *
 * @remarks
 * Linked studies count in scan date order, but the original report-order rule must also allow settlement.
 * A matching repeat takes priority over conflicting results, which cancel only settlements.
 * Marker repeats require `later` in report date order, linked or not.
 */
export function settleFinding(
  finding: Pick<FindingDraft, "kind" | "citedKeys" | "citedStudyIds"> & { title?: string },
  current: Visit,
  later: LaterVisit[],
  typicalGap: number | null = null,
): Settlement | undefined {
  if (finding.kind === "study_alert") {
    const study = current.studies.find(({ id }) => id === finding.citedStudyIds[0]);
    if (!study) return undefined;
    const base = baseScanSettlement(study, current, later);
    if (!base) return undefined;
    const { settlement, match, alerts } = base;
    if (settlement.state === "settled" && settlement.alertKeys.includes("cyst")) {
      const directions = new Set(
        alerts.flatMap((text) =>
          mixed.test(text) || joinsSites.test(text) ? sides("") : sides(text),
        ),
      );
      const oppositeSide =
        directions.size === 1 ? (directions.has("right") ? "left" : "right") : undefined;
      if (
        [match.findings, match.impression, match.result].some(
          (text) =>
            blocksCystSettlement(text, oppositeSide) ||
            hasUnresolvedRenalFinding(text, oppositeSide),
        )
      ) {
        return undefined;
      }
      const renalCyst = alerts.some((text) => {
        if (!alertKeys([text]).has("cyst")) return false;
        const named = sitesOf(text);
        return (named.length ? named : scanSites(study)).some(({ site }) => site === "kidney");
      });
      if (
        renalCyst &&
        [match.findings, match.impression, match.result].some((text) =>
          hasRenalCystConflict(text, oppositeSide),
        )
      ) {
        return undefined;
      }
      const organs = (text: string) => sitesOf(text).filter(({ site }) => !mixedRegion.test(site));
      const isRenal = ({ site }: Sites[number]) => site === "kidney" || site === "kub";
      const summaries = [study.impression, study.result].flatMap((text) => organs(text ?? ""));
      const original = summaries.length ? summaries : organs(study.findings ?? "");
      const context = original.length ? original : scanSites(study).filter(isRenal);
      const renalSides = new Set(
        alerts.flatMap((text) => {
          if (!alertKeys([text]).has("cyst")) return [];
          const named = organs(text);
          const source = named.length ? named : context;
          const renal = source.filter(isRenal);
          return renal.length
            ? sides(
                text,
                renal.flatMap(({ sides }) => sides),
              )
            : [];
        }),
      );
      const otherSide =
        renalSides.size === 1 ? (renalSides.has("right") ? "left" : "right") : undefined;
      const type = modality(study);
      const wanted = wantedRegions(study, alerts);
      if (
        renalSides.size &&
        later.some(
          (visit) =>
            visit.linked &&
            visit.studies.some(
              (scan) =>
                studyDate(visit, scan) >= settlement.date &&
                (scan === match ||
                  (modality(scan) === type &&
                    (type !== null || scan.kind === study.kind) &&
                    [...regions(scan)].some((region) => wanted.includes(region)) &&
                    sides(studyName(scan)).some((side) => renalSides.has(side)))) &&
                [scan.findings, scan.impression, scan.result].some((text) =>
                  hasRenalCystConflict(text, otherSide),
                ),
            ),
        )
      ) {
        return undefined;
      }
    }
    return settlement;
  }
  const [key] = finding.citedKeys;
  if ((finding.kind === "risk" || finding.kind === "change") && key) {
    if (finding.title && later.length && repeatReading(finding, pickMarkers(current))) return;
    return settleMarker(key, current, later, typicalGap);
  }
  return undefined;
}

/**
 * Lists the questions for the doctor that do not name a settled finding.
 *
 * @remarks
 * Put partial matches last so they cannot displace other questions at the display limit.
 */
export function openQuestions(questions: string[], settled: Pick<Settlement, "subject">[]) {
  const matchesSubject = settled.map(({ subject }) => {
    const escaped = subject.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const pattern = new RegExp(`(?<![\\p{L}\\p{Nd}-])${escaped}(?![\\p{L}\\p{Nd}])`, "u");
    const longer = catalogNames.filter((name) => name !== subject && name.includes(subject));
    return (question: string) => {
      let rest = question;
      for (const name of longer) rest = rest.replaceAll(name, " ");
      return pattern.test(rest);
    };
  });
  const open: string[] = [];
  const partial: string[] = [];
  for (const question of questions) {
    if (!settled.some(({ subject }) => question.includes(subject))) open.push(question);
    else if (!matchesSubject.some((matches) => matches(question))) partial.push(question);
  }
  return [...open, ...partial];
}
