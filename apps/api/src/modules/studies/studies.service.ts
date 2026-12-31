import type Anthropic from "@anthropic-ai/sdk";
import {
  catalogWithStudiesByKey,
  derived,
  type EngineValue,
  isReversedRange,
  markers,
  normaliseUnit,
  studyMarkers,
  toCanonical,
} from "@mediwise/engine";
import { type PageClass, type StudyKind, studyKinds } from "@mediwise/shared";
import { z } from "zod";
import { AppError } from "../../common/errors.js";
import { redraft } from "../../common/redraft.js";
import {
  callTool,
  doubtfulRange,
  printedRange,
  type ReportPage,
  type StepUsage,
} from "../extraction/index.js";

export type StudyPage = { page: ReportPage; pageClass: PageClass; pageIndex: number };

export type StudyMeasurement = {
  key: string;
  value: number | null;
  valueText: string | null;
  unit: string | null;
  printedRange: string | null;
};

export type StudyDraft = {
  kind: StudyKind;
  pageIndex: number;
  bodyRegion: string | null;
  findingsText: string | null;
  impressionText: string | null;
  familyHistory: string | null;
  specimen: string | null;
  adequacy: string | null;
  resultText: string | null;
  performedAt: string | null;
  signedBy: string | null;
  measurements: StudyMeasurement[];
  repeats?: StudyMeasurement[];
};

const vitalEntries = [...markers, ...derived].filter((entry) => entry.category === "vitals");
const vitalKeys = new Set(vitalEntries.map((entry) => entry.key));
const measurementEntries = [...vitalEntries, ...studyMarkers];
const measurementKeys = measurementEntries.map((entry) => entry.key) as [string, ...string[]];
const unitOf = new Map(vitalEntries.map((entry) => [entry.key, entry.unit]));
const plausible: Record<string, [number, number]> = {
  height: [100, 250],
  weight: [20, 300],
  systolic_bp: [50, 300],
  diastolic_bp: [30, 200],
  pulse: [20, 250],
  bmi: [10, 80],
};

const printed = z.string().nullable();

/** Fixed measurement keys avoid a second mapping call while preserving dimensions as text. */
const studiesSchema = z.object({
  ageYears: z.number().optional().describe("Patient age in years, as printed"),
  labName: z.string().trim().min(1).optional(),
  studies: z.array(
    z.object({
      page: z.number().int(),
      lastPage: z.number().int().nullish(),
      kind: z.enum(studyKinds),
      bodyRegion: printed,
      performedAt: z.iso.date().nullable(),
      signedBy: printed,
      findings: printed,
      impression: printed,
      familyHistory: printed,
      specimen: printed.optional(),
      adequacy: printed.optional(),
      result: printed.optional(),
      measurements: z
        .array(
          z.tuple([
            z.enum(measurementKeys),
            z.union([z.number(), z.string()]),
            z.string().nullable(),
            z.string().nullable(),
          ]),
        )
        .describe("[key, value, unit, range]"),
    }),
  ),
});

const studiesSystem = `You copy what is printed on health check pages: imaging reports, ECG printouts, medical examination forms and pathology reports. Call the record_studies tool once.

- Copy only printed words and printed numbers. Never compute, convert, round or infer a value.
- Never read an X-ray film, a scan image or an ECG trace. Read only the text and numbers that are printed or written on the page.
- Never interpret a result. Do not judge whether a value is normal.
- studies has one entry for each report on the pages. page is the number of the page where the report starts.
- If a report continues on another page, set lastPage to the page number where the report ends.
- kind is xray, ultrasound, ct, mri, ecg, examination for a medical examination or fitness form, pathology for a cytology, histopathology, biopsy, PAP smear or FNAC report, or other.
- bodyRegion is the body part as printed, for example "Chest PA" or "Abdomen and pelvis", or null.
- performedAt is the date of the study as YYYY-MM-DD, or null when no date is printed. Printed dates put the day first, so 01.02.2025 is 2025-02-01.
- signedBy is the name of the doctor who signed, as printed, or null.
- findings is the findings text as printed, one line for each organ or finding. For an examination form, use one "Field: value" line for each clinical examination field and for vision. Use null when there are no findings.
- impression is the impression or conclusion as printed, one sentence per line. Leave out advice lines such as "Kindly correlate clinically". For an ECG, copy each printed interpretation line, one per line. For an examination form, copy the fitness verdict and the doctor's comments. Use null when none is printed.
- familyHistory is the family history of an examination form as written, or null.
- specimen, adequacy and result are for a pathology report only. Use null for every other kind.
- specimen is the specimen type as printed, for example "Cervical smear". adequacy is the specimen adequacy as printed.
- result is the printed result line. For a PAP smear, copy the Bethesda general categorisation, for example "Negative for Intraepithelial Lesion or Malignancy". For a biopsy or FNAC, copy the printed diagnosis line.
- For a pathology report, findings is the microscopy text as printed, and impression is the printed impression. Leave out notes about the test method.
- measurements has one entry for each printed measurement that has a key in the list below. Each entry has exactly 4 items: [key, value, unit, range].
- value is a number when one number is printed. Copy a size with two numbers, such as "90 x 44", as text.
- A blood pressure written as 107/67 is two entries: systolic_bp 107 and diastolic_bp 67.
- unit is the printed unit, or null. range is the printed reference range, or null.
- Skip a printed value that has no key in the list. Skip a field that is empty on the page.
- Never copy the patient's name, phone number, email address, employer, address or any ID number.
- ageYears is the patient's age in years as printed. Leave it out when no age is printed.
- labName is the lab, hospital or imaging centre printed on the letterhead of page 1, for example "Lakeview Imaging Centre". It is never a doctor or a patient. Leave it out when no letterhead is printed.

Keys, one key: name per line:
${measurementEntries.map(({ key, name }) => `${key}: ${name}`).join("\n")}`;

const studiesTool: Anthropic.Tool = {
  name: "record_studies",
  description:
    "Records each imaging report, ECG printout, examination form and pathology report, copied as printed.",
  input_schema: z.toJSONSchema(studiesSchema) as Anthropic.Tool.InputSchema,
};

const classNames: Partial<Record<PageClass, string>> = {
  imaging_report: "an imaging report",
  ecg_printout: "an ECG printout",
  examination_form: "an examination form",
  pathology_report: "a pathology report",
};

const maxStudyPageChars = 30_000;

function studyPageText(text: string) {
  if (text.length <= maxStudyPageChars) return text;
  const compact = text.replace(/ {3,}/g, "  ");
  if (compact.length > maxStudyPageChars) {
    throw new AppError(
      413,
      "One page has more than 30,000 characters. Upload photos of the pages instead of the PDF.",
    );
  }
  return compact;
}

export function assertStudyPageLength(pages: StudyPage[]) {
  for (const { page } of pages) {
    if ("text" in page) studyPageText(page.text);
  }
}

function pageBlocks(pages: StudyPage[]) {
  return pages.flatMap(({ page, pageClass }, index): Anthropic.ContentBlockParam[] => {
    const label = `Page ${index + 1} is ${classNames[pageClass] ?? "a health check page"}`;
    if ("text" in page) {
      const text = studyPageText(page.text);
      return [{ type: "text", text: `${label}:\n<page ${index + 1}>\n${text}\n</page>` }];
    }
    const mediaType = page.mime as Anthropic.Base64ImageSource["media_type"];
    return [
      { type: "text", text: `${label}, as an image:` },
      {
        type: "image",
        source: { type: "base64", media_type: mediaType, data: page.image.toString("base64") },
      },
    ];
  });
}

const dimensions = /^(\d+(?:\.\d+)?)\s*[x\u00d7*]\s*(\d+(?:\.\d+)?)$/i;

export function sizeInUnit(key: string, valueText: string | null, value: number | null) {
  if (!valueText || value === null) return valueText;
  const size = dimensions.exec(valueText);
  if (!size || Number(size[1]) === value) return valueText;
  const entry = catalogWithStudiesByKey.get(key);
  if (!entry) return valueText;
  const conversion = entry.conversions.find(
    ({ from }) => toCanonical(entry, Number(size[1]), from) === value,
  );
  if (!conversion) return valueText;
  const width = toCanonical(entry, Number(size[2]), conversion.from);
  return Number.isFinite(width) ? `${value} x ${width}` : valueText;
}

const rangeLabel = /^(?:n|normal(?:\s+(?:range|size))?)\b\s*:?\s*/i;
const rangePrefix = String.raw`(?:[<>]=?|[\u2264\u2265]|up\s*to|less\s+than|below|more\s+than|above)?`;
const rangeBound = String.raw`\d+(?:\.\d+)?(?:\s*([a-z\u00b0/]+)\b)?`;
const rangeForm = new RegExp(
  String.raw`^${rangePrefix}\s*${rangeBound}(?:\s*(?:-|\u2013|to)\s*${rangeBound})?$`,
  "i",
);

function rangeBody(range: string) {
  const text = range
    .trim()
    .replace(/\.(?=\s*\)?$)/, "")
    .trimEnd();
  const body = text.replace(rangeLabel, "");
  if (!body.startsWith("(") || !body.endsWith(")")) return body;
  const inner = body.slice(1, -1).trim();
  return body === text ? inner.replace(rangeLabel, "") : inner;
}

type Scale = { factor: number; offset?: number };

function sameScale(a: Scale, b: Scale) {
  return a.factor === b.factor && (a.offset ?? 0) === (b.offset ?? 0);
}

function studyUnit(unit: string) {
  const name = normaliseUnit(unit).replace(/\.$/, "");
  if (name === "msec" || name === "msecs") return "ms";
  if (name === "beatsperminute") return "bpm";
  return name.replace(/^(mm|cm|ms|s)s$/, "$1");
}

const strictBound = String.raw`(\d+(?:\.\d+)?)(?:\s*([a-z\u00b0/]+)\b)?`;
const strictForm = new RegExp(
  String.raw`^(${rangePrefix})\s*${strictBound}(?:\s*([-~\u2013\u301c\uff5e]|to)\s*${strictBound})?$`,
  "i",
);
const rangeNote = /\s*\((?:bazett'?s?|fridericia|adults?|men|women|males?|females?)\)\.?$/i;
const paperSpeed = /\s*\((?:25|50)\s*mm\/s(?:ec)?\)$/i;
const tilde = /[~\u301c\uff5e]/;

function strictRange(text: string, allowPrefixedPair = false) {
  const note = rangeNote.exec(text)?.[0] ?? "";
  const match = strictForm.exec(rangeBody(text.slice(0, text.length - note.length)));
  if (!match) return undefined;
  const [, prefix, low, first, separator, high, second] = match;
  if (prefix && separator && !allowPrefixedPair) return undefined;
  return { prefix, low: Number(low), first, separator, high: Number(high ?? low), second, note };
}

export function strictUnit(unit: string) {
  const name = studyUnit(unit);
  if (/^milliseconds?$/.test(name)) return "ms";
  if (/^(?:sec|seconds?)$/.test(name)) return "s";
  return name === "beats/minute" ? "bpm" : name;
}

function plausibleSize(key: string, unit: string, size: number) {
  if (unit === "ms") return size >= 10 && size <= 5000;
  if (key === "sokolow_lyon") return size <= 10;
  if (key === "liver_length" || key === "spleen_length") return size >= 2 && size <= 40;
  if (key === "right_kidney_length" || key === "left_kidney_length")
    return size >= 20 && size <= 400;
  if (key === "portal_vein_diameter" || key === "cbd_diameter") return size >= 1 && size <= 30;
  return true;
}

function strictRangeInUnit(
  key: string,
  range: string,
  printedUnit: string | null,
  unit: string,
  value?: number | null,
) {
  const entry = catalogWithStudiesByKey.get(key);
  const match = strictRange(range);
  if (!entry || !match) return undefined;
  const scaleOf = (word: string): Scale | undefined => {
    const name = strictUnit(word);
    if (name === normaliseUnit(entry.unit)) return { factor: 1 };
    if (entry.unit === "ms" && name === "s") return { factor: 1000 };
    return entry.conversions.find(({ from }) => normaliseUnit(from) === name);
  };
  const target = scaleOf(unit);
  if (!target) return undefined;
  const { prefix, low, first, separator, high, second, note } = match;
  const word = first ?? second;
  if (!word) {
    const source = printedUnit && scaleOf(printedUnit);
    if (!source || (!prefix && !separator)) return undefined;
    if (
      (key === "portal_vein_diameter" || key === "cbd_diameter") &&
      source.factor === 1 &&
      value !== null &&
      value !== undefined &&
      value >= 2 &&
      Math.max(low, high) < 2
    ) {
      const bounds = separator ? `${low}-${high}` : range.replace(/less\s+than|below/i, "<");
      if (doubtfulRange(value, bounds) && !doubtfulRange(value / 10, bounds)) return null;
    }
    const plausible = (n: number) =>
      plausibleSize(key, entry.unit, n * source.factor + (source.offset ?? 0));
    if (plausible(Math.max(low, high))) return undefined;
    return value !== null && value !== undefined && plausible(value) ? null : undefined;
  }

  const left = scaleOf(word);
  const right = second ? scaleOf(second) : left;
  if (!left || !right) return undefined;
  if (sameScale(left, target) && sameScale(right, target)) return range;
  const hasTilde = tilde.test(separator ?? "");
  const seconds = strictUnit(word) === "s" || strictUnit(unit) === "s";
  if (sameScale(left, right) && !seconds && !hasTilde) return undefined;

  const lower = low * left.factor + (left.offset ?? 0);
  const upper = high * right.factor + (right.offset ?? 0);
  if (entry.unit === "ms" && !plausibleSize(key, entry.unit, Math.max(lower, upper)))
    return undefined;
  const convert = (n: number) =>
    Number(((n - (target.offset ?? 0)) / target.factor).toPrecision(15));
  const start = convert(lower);
  const end = convert(upper);
  if (!Number.isFinite(start) || !Number.isFinite(end) || (separator && start === end))
    return undefined;
  const parts = [
    prefix,
    start,
    hasTilde ? "-" : separator,
    separator && end,
    unit.replace(/\.$/, ""),
  ];
  return parts.filter((part) => part !== undefined && part !== "").join(" ") + note;
}

function matchingRangePart(range: string, unit: string) {
  const pair = /^([^()]+)\(([^()]+)\)\.?$/.exec(range.trim());
  if (!pair) return null;
  const [outer, inner] = pair.slice(1).map((part) => {
    const match = strictRange(part);
    const word = match?.first ?? match?.second;
    if (!match || !word) return undefined;
    const name = strictUnit(word);
    if (match.second && strictUnit(match.second) !== name) return undefined;
    return { name, text: part.trim(), bounded: Boolean(match.prefix || match.separator) };
  });
  if (!outer || !inner || outer.name === inner.name) return null;
  const name = strictUnit(unit);
  return [outer, inner].find((part) => part.bounded && part.name === name)?.text ?? null;
}

function decimalParts(value: string) {
  const [whole = "", fraction = ""] = value.split(".");
  return [whole.replace(/^0+(?=\d)/, ""), fraction.replace(/0+$/, "")] as const;
}

const sizeLimitDigits = String.raw`(\d{1,6}(?:\.\d{1,6})?)\s*(mm|cm)`;
const sizeLimitPair = new RegExp(
  String.raw`^(<=?|\u2264)\s*${sizeLimitDigits}\s*\(\s*${sizeLimitDigits}\s*\)\.?$`,
  "i",
);

function equivalentSizeLimit(range: string, unit: string) {
  const pair = sizeLimitPair.exec(range.trim());
  if (!pair) return null;
  const [, prefix, outer, outerUnit, inner, innerUnit] = pair;
  const from = studyUnit(outerUnit!);
  const to = studyUnit(innerUnit!);
  if (from === to) return null;
  const [cmWhole, cmFraction] = decimalParts((from === "cm" ? outer : inner)!);
  const [mmWhole, mmFraction] = decimalParts((from === "mm" ? outer : inner)!);
  const shiftedWhole = `${cmWhole}${cmFraction[0] ?? "0"}`.replace(/^0+(?=\d)/, "");
  if (shiftedWhole !== mmWhole || cmFraction.slice(1) !== mmFraction) return null;
  const target = studyUnit(unit);
  if (target === from) return { prefix, high: Number(outer) };
  if (target === to) return { prefix, high: Number(inner) };
  return null;
}

export function rangeInUnit(
  key: string,
  range: string | null,
  printedUnit: string | null,
  unit: string | null,
  value?: number | null,
) {
  const entry = catalogWithStudiesByKey.get(key);
  if (!range || !unit || !entry) return originalRangeInUnit(key, range, printedUnit, unit);
  if (entry.unit === "ms" && strictUnit(unit) === "ms") {
    const note = paperSpeed.exec(range)?.[0] ?? "";
    let cleaned = range.slice(0, range.length - note.length);
    const colon = cleaned.indexOf(":");
    if (colon >= 0) {
      const label = cleaned.slice(0, colon).trim().toLowerCase();
      const names = [entry.name, entry.shortName, ...entry.aliases];
      if (names.some((name) => name?.toLowerCase() === label)) cleaned = cleaned.slice(colon + 1);
    }
    cleaned = cleaned.replace(/(?<![\d.,])0,(\d{1,3})(?!\d)/g, "0.$1");
    const match = cleaned !== range && strictRange(cleaned);
    if (
      match &&
      strictUnit(match.first ?? match.second ?? "") === "s" &&
      (!match.second || strictUnit(match.second) === "s")
    ) {
      const converted = strictRangeInUnit(key, cleaned, printedUnit, unit, value);
      if (typeof converted === "string") return converted + note;
    }
  }
  if ((key === "portal_vein_diameter" || key === "cbd_diameter") && range.includes(",")) {
    const decimal = range.replace(/(\d),(?=\d)/g, "$1.");
    const match = strictRange(decimal);
    if (
      match &&
      !match.first &&
      !match.second &&
      strictRangeInUnit(key, decimal, printedUnit, unit, value) === null
    )
      return null;
  }
  const strict = strictRangeInUnit(key, range, printedUnit, unit, value);
  if (strict !== undefined) return strict;
  return originalRangeInUnit(key, range, printedUnit, unit) ?? matchingRangePart(range, unit);
}

function cleanPrintedRange({ key, value, unit, printedRange: range }: StudyMeasurement) {
  if (value === null || !range) return null;
  if (catalogWithStudiesByKey.get(key)?.unit === "ms") range = range.replace(paperSpeed, "");
  if (/\d,\d{1,2}(?!\d)/.test(range)) range = range.replace(/(\d),(?=\d)/g, "$1.");
  range = range
    .replace(/[\u2010-\u2014\u2212]/g, "-")
    .replace(/mm\s*Hg|kg\/m[2²]/gi, "")
    .replace(/beats(?:\s+per\s+|\/)minute/gi, "bpm");
  if (unit) range = matchingRangePart(range, unit) ?? range;
  const converted = rangeInUnit(key, range, unit, unit, value);
  if (converted === null) return null;
  const match = strictRange(converted);
  let bounds: ReturnType<typeof printedRange>;
  if (!match) bounds = printedRange(converted);
  else if (match.separator) bounds = { referenceLow: match.low, referenceHigh: match.high };
  else if (!match.prefix) return null;
  else if (/^(?:<|\u2264|up|less|below)/i.test(match.prefix))
    bounds = { referenceHigh: match.high };
  else bounds = { referenceLow: match.low };
  const { referenceLow, referenceHigh } = bounds;
  if (isReversedRange(referenceLow, referenceHigh)) return null;
  return referenceLow === undefined && referenceHigh === undefined ? null : bounds;
}

function implausibleInterval({ key, unit, value }: StudyMeasurement) {
  if (value === null || catalogWithStudiesByKey.get(key)?.unit !== "ms") return false;
  const ms = strictUnit(unit ?? "") === "s" ? value * 1000 : value;
  return !plausibleSize(key, "ms", ms);
}

function combinedPressureLimit(key: string, range: string, unit: string) {
  if ((key !== "systolic_bp" && key !== "diastolic_bp") || studyUnit(unit) !== "mmhg") return null;
  const pattern = /^(<=?|\u2264)\s*(\d{1,3})\s*\/\s*(\d{1,3})(?:\s*mm\s*Hg)?$/i;
  const match = pattern.exec(rangeBody(range));
  if (!match) return null;
  const systolic = Number(match[2]);
  const diastolic = Number(match[3]);
  if (systolic <= diastolic) return null;
  return { prefix: match[1], high: key === "systolic_bp" ? systolic : diastolic };
}

const maxExtraRangeLength = 200;
const beatsPerMin = /\bbeats\s+per\s+min\b/gi;

function extraVitalBounds(measurement: StudyMeasurement) {
  const { key, unit, printedRange: range } = measurement;
  if (!unit || !range) return null;
  const name = strictUnit(unit);
  const bmi = key === "bmi" && name === "kg/m2";
  const rate =
    (key === "pulse" || key === "heart_rate") &&
    /^(?:bpm|beatspermin|beats\/min|\/min|b\/min|permin|\/bpm)$/.test(name);
  if (!bmi && !rate) return null;
  const cleaned = bmi ? range.replace(/kg\/m\^2\b/gi, "") : range.replace(beatsPerMin, "bpm");
  if (cleaned === range) return null;
  const match = strictRange(cleaned);
  if (
    !match ||
    [match.first, match.second].some((word) => word && (!rate || strictUnit(word) !== "bpm"))
  )
    return null;
  return cleanPrintedRange({ ...measurement, printedRange: cleaned, unit: rate ? "bpm" : unit });
}

export function outsidePrintedRange(
  measurement: StudyMeasurement,
  bounds = cleanPrintedRange(measurement),
) {
  const { key, value, unit, printedRange: range } = measurement;
  if (value === null) return false;
  if (unit && range && range.length <= maxExtraRangeLength) {
    const entry = catalogWithStudiesByKey.get(key);
    const limit =
      combinedPressureLimit(key, range, unit) ??
      (entry?.unit === "mm" || entry?.unit === "cm" ? equivalentSizeLimit(range, unit) : null);
    if (limit && (value > limit.high || (value === limit.high && limit.prefix === "<")))
      return true;
    bounds ??= extraVitalBounds(measurement);
  }
  if (!bounds) return false;
  const { referenceLow, referenceHigh } = bounds;
  return (
    implausibleInterval(measurement) ||
    (referenceLow !== undefined && value < referenceLow) ||
    (referenceHigh !== undefined && value > referenceHigh)
  );
}

export function doubtfulStudyRange(
  measurement: StudyMeasurement,
  bounds = cleanPrintedRange(measurement),
) {
  const { key, value, printedRange: range } = measurement;
  if (outsidePrintedRange(measurement, bounds)) return true;
  return (
    doubtfulRange(value, range) && (!bounds || catalogWithStudiesByKey.get(key)?.unit !== "ms")
  );
}

export function studyRangeFields(measurement: StudyMeasurement) {
  const bounds = cleanPrintedRange(measurement);
  const unit = strictUnit(measurement.unit ?? "");
  return {
    unit:
      bounds && !implausibleInterval(measurement) && (unit === "ms" || unit === "bpm")
        ? unit
        : (measurement.unit ?? undefined),
    outsidePrintedRange: outsidePrintedRange(measurement, bounds),
    doubtfulRange: doubtfulStudyRange(measurement, bounds),
  };
}

function originalRangeInUnit(
  key: string,
  range: string | null,
  printedUnit: string | null,
  unit: string | null,
) {
  if (!range) return range;
  const entry = catalogWithStudiesByKey.get(key);
  const printed = studyUnit(printedUnit ?? "");
  const stored = studyUnit(unit ?? "");
  if (!entry) return printed === stored ? range : null;

  const scales = new Map<string, Scale>([[normaliseUnit(entry.unit), { factor: 1 }]]);
  for (const conversion of entry.conversions)
    scales.set(normaliseUnit(conversion.from), conversion);
  const scaleOf = (word: string) => {
    const name = studyUnit(word);
    return scales.get(name) ?? scales.get(name.replace(/s$/, ""));
  };
  const target = scaleOf(stored);
  const pair = /^([^()]+)\(([^()]+)\)\.?$/.exec(range.trim());
  if (pair && target) {
    const [outer, inner] = pair.slice(1).map((part) => {
      const match = rangeForm.exec(rangeBody(part));
      if (!match) return undefined;
      const units = match.slice(1).filter(Boolean).map(scaleOf);
      const first = units[0];
      if (!first || units.some((scale) => !scale || !sameScale(first, scale))) return undefined;
      return { text: part.trim(), scale: first };
    });
    if (outer && inner && !sameScale(outer.scale, inner.scale)) {
      if (sameScale(outer.scale, target)) return outer.text;
      if (sameScale(inner.scale, target)) return inner.text;
      return null;
    }
  }

  let named: Scale | undefined;
  const words = range.match(/beats\s+per\s+minute|[a-z\u00b0/]+/gi) ?? [];
  for (const word of words.flatMap((word) => (scaleOf(word) ? [word] : word.split("/")))) {
    const scale = scaleOf(word);
    if (!scale) continue;
    if (named && !sameScale(named, scale)) return null;
    named = scale;
  }
  if (printed === stored && !target) {
    return !named || (!stored && sameScale(named, { factor: 1 })) ? range : null;
  }
  const source = named ?? scaleOf(printed);
  if (!source || !target || !unit) return null;
  if (sameScale(source, target)) return range;

  const match = rangeForm.exec(rangeBody(range));
  if (!match || match.slice(1).some((word) => word && !scaleOf(word))) return null;
  let valid = true;
  const converted = range.replace(/\d+(?:\.\d+)?|[a-z\u00b0/]+/gi, (part) => {
    if (scaleOf(part)) return unit.replace(/\.$/, "");
    if (!/^\d/.test(part)) return part;
    const canonical = Number(part) * source.factor + (source.offset ?? 0);
    const result = (canonical - (target.offset ?? 0)) / target.factor;
    if (!Number.isFinite(result)) valid = false;
    return String(Number(result.toPrecision(15)));
  });
  return valid ? converted : null;
}

function boundFactor(first: string, second: string) {
  const from = studyUnit(second);
  const to = studyUnit(first);
  if (from === "cm" && to === "mm") return 10;
  if (from === "mm" && to === "cm") return 0.1;
  if (from === "s" && to === "ms") return 1000;
  if (from === "ms" && to === "s") return 0.001;
  return 1;
}

export function shownRange(range: string | null) {
  if (!range || !tilde.test(range)) return originalShownRange(range);
  const pulse =
    range.length <= maxExtraRangeLength
      ? range.replace(/\bbeats\s+per\s+min(?:ute)?\b/gi, "bpm")
      : range;
  if (pulse !== range) {
    const match = strictRange(pulse, true);
    if (
      match?.separator &&
      tilde.test(match.separator) &&
      match.low > match.high &&
      [match.first, match.second].every((word) => !word || strictUnit(word) === "bpm")
    )
      return null;
  }
  const match = strictRange(range.replace(/\u00b0/g, "deg"), true);
  if (!match?.separator || !tilde.test(match.separator)) return originalShownRange(range);
  const { first, second } = match;
  const singleUnit = first ?? second;
  if (
    match.prefix &&
    !(first && second) &&
    match.low > match.high &&
    (!singleUnit || /^(mm|cm|ms|deg|degrees|bpm|(?:beats)?\/min)$/.test(studyUnit(singleUnit)))
  )
    return null;
  if (match.prefix && studyUnit(first ?? "") !== studyUnit(second ?? ""))
    return originalShownRange(range);
  if (
    singleUnit &&
    !(first && second) &&
    !/^(mm|cm|ms|s|mv|bpm|deg|degrees|sec)$/.test(studyUnit(singleUnit))
  )
    return originalShownRange(range);
  if (first && second && studyUnit(first) !== studyUnit(second) && boundFactor(first, second) === 1)
    return originalShownRange(range);
  return originalShownRange(range.replace(tilde, " - ")) === null ? null : range;
}

function originalShownRange(range: string | null) {
  if (!range) return range;
  let factor = 1;
  const bounds = rangeBody(range)
    .replace(/[\u2212\u2014]/g, "-")
    .replace(/^\u2013\s*(?=\d)/, "-")
    .replace(
      /(\d)\s*(?!to\b)([a-z\u00b0/]+)\.?\s*(?:-|\u2013|\bto)\s*(-?\d+(?:[.,]\d+)*)\s*([a-z\u00b0/]+)?/i,
      (_, digit: string, first: string, high: string, second?: string) => {
        if (second) factor = boundFactor(first, second);
        return `${digit} - ${high}`;
      },
    );
  const { referenceLow, referenceHigh } = printedRange(bounds);
  if (referenceHigh === undefined) return range;
  const high = factor === 1 ? referenceHigh : Number((referenceHigh * factor).toPrecision(15));
  return isReversedRange(referenceLow, high) ? null : range;
}

const blank = (text: string | null) => (text?.trim() ? text.trim() : null);

function withoutLabel(text: string | null) {
  return text?.replace(/^\s*(final\s+)?(impression|conclusion)\s*:\s*/gim, "") ?? null;
}

/**
 * Keep dimensions as text and score the first number as length.
 *
 * @remarks
 * Handwritten forms may embed units in labels, so infer catalog units only for plausible vitals. Drop
 * nonnumeric range notes such as (Bazett).
 */
function toMeasurement(
  key: string,
  value: number | string,
  unit: string | null,
  range: string | null,
): StudyMeasurement {
  const text = typeof value === "string" ? value.trim() : null;
  const size = text ? dimensions.exec(text) : null;
  const plain = text && /^-?\d+(?:\.\d+)?$/.test(text) ? Number(text) : null;
  const number = typeof value === "number" ? value : (plain ?? (size ? Number(size[1]) : null));
  const [low, high] = plausible[key] ?? [Infinity, -Infinity];
  const assumed = !blank(unit) && number !== null && number >= low && number <= high;
  return {
    key,
    value: number,
    valueText: plain === null ? text : null,
    unit: assumed ? (unitOf.get(key) ?? null) : blank(unit),
    printedRange: range && /\d/.test(range) ? range.trim() : null,
  };
}

const studyPrompt = "Record every study on these pages with the record_studies tool.";

export function studyRequest(pages: StudyPage[], usage: StepUsage, text = studyPrompt) {
  const content = [...pageBlocks(pages), { type: "text" as const, text }];
  return [studiesTool, studiesSystem, content, usage] as const;
}

function hasStudyContent(study: StudyDraft) {
  return Boolean(
    study.findingsText ||
    study.impressionText ||
    study.resultText ||
    [...study.measurements, ...(study.repeats ?? [])].some(
      ({ value, valueText }) => value !== null || valueText?.trim(),
    ),
  );
}

/** Retry validation once with feedback and let lab results survive unreadable studies. */
export async function readStudies(pages: StudyPage[], usage: StepUsage) {
  const none = {
    studies: [] as StudyDraft[],
    ageYears: undefined,
    labName: undefined,
    uncheckedStudyPages: pages.length,
  };
  if (pages.length === 0) return none;
  const draft = async (text: string) => {
    const input = await callTool(...studyRequest(pages, usage, text));
    const parsed = studiesSchema.safeParse(input);
    if (parsed.success) {
      const covered = new Set<number>();
      const empty = new Set<number>();
      const studies = parsed.data.studies.map((study): StudyDraft => {
        const seen = new Set<string>();
        const measurements: StudyMeasurement[] = [];
        const repeats: StudyMeasurement[] = [];
        for (const [key, value, unit, range] of study.measurements) {
          const target = seen.has(key) ? repeats : measurements;
          target.push(toMeasurement(key, value, unit, range));
          seen.add(key);
        }
        const page = pages.length === 1 ? 1 : study.page;
        const start = pages[page - 1];
        const row: StudyDraft = {
          kind: study.kind,
          pageIndex: pages[Math.min(Math.max(page - 1, 0), pages.length - 1)]?.pageIndex ?? 0,
          bodyRegion: blank(study.bodyRegion),
          findingsText: blank(study.findings),
          impressionText: blank(withoutLabel(study.impression)),
          familyHistory: blank(study.familyHistory),
          specimen: blank(study.specimen ?? null),
          adequacy: blank(study.adequacy ?? null),
          resultText: blank(study.result ?? null),
          performedAt: study.performedAt,
          signedBy: blank(study.signedBy),
          measurements,
          ...(repeats.length && { repeats }),
        };
        if (start) {
          const target = hasStudyContent(row) ? covered : empty;
          const end = Math.max(page, study.lastPage ?? page);
          for (let i = page - 1; i < end && i < pages.length; i++) {
            if (pages[i]?.pageClass === start.pageClass) target.add(i);
          }
        } else if (!hasStudyContent(row)) {
          empty.add(Math.min(Math.max(page - 1, 0), pages.length - 1));
        }
        return row;
      });
      const { ageYears, labName } = parsed.data;
      for (const index of empty) covered.delete(index);
      const uncheckedStudyPages = pages.length - covered.size;
      return { value: { studies, ageYears, labName, uncheckedStudyPages } };
    }
    const errors =
      input === undefined ? "No record_studies call was made." : z.prettifyError(parsed.error);
    return { feedback: `Your previous call failed validation:\n${errors}` };
  };
  return (await redraft(2, studyPrompt, draft)) ?? none;
}

export function isVital(key: string) {
  return vitalKeys.has(key);
}

export function vitalValues(studies: StudyDraft[]): EngineValue[] {
  const seen = new Set<string>();
  return studies.flatMap((study) =>
    study.measurements.flatMap((measurement) => {
      if (!isVital(measurement.key) || measurement.value === null || seen.has(measurement.key)) {
        return [];
      }
      seen.add(measurement.key);
      return [
        {
          rawName:
            measurementEntries.find((entry) => entry.key === measurement.key)?.name ??
            measurement.key,
          markerKey: measurement.key,
          value: measurement.value,
          ...studyRangeFields(measurement),
        },
      ];
    }),
  );
}
