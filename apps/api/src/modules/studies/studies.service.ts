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
const rangeBound = String.raw`(\d+(?:\.\d+)?)(?:\s*([a-z\u00b0/]+)\b)?`;
const rangeForm = new RegExp(
  String.raw`^(${rangePrefix})\s*${rangeBound}(?:\s*([-~\u2013\u301c\uff5e]|to)\s*${rangeBound})?$`,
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

function parseRange(text: string) {
  const match = rangeForm.exec(rangeBody(text));
  if (!match) return undefined;
  const [, prefix, low, first, separator, high, second] = match;
  return { prefix, low: Number(low), first, separator, high: Number(high ?? low), second };
}

function plausibleBound(key: string, unit: string, largest: number) {
  if (unit === "ms") return largest >= 10 && largest <= 5000;
  if (key === "sokolow_lyon") return largest <= 10;
  if (key === "liver_length" || key === "spleen_length") return largest >= 2 && largest <= 40;
  if (key === "right_kidney_length" || key === "left_kidney_length")
    return largest >= 20 && largest <= 400;
  if (key === "portal_vein_diameter" || key === "cbd_diameter")
    return largest >= 1 && largest <= 30;
  return true;
}

type Scale = { factor: number; offset?: number };

function sameScale(a: Scale, b: Scale) {
  return a.factor === b.factor && (a.offset ?? 0) === (b.offset ?? 0);
}

function studyUnit(unit: string) {
  const name = normaliseUnit(unit).replace(/\.$/, "");
  if (/^(?:msec|millisecond)s?$/.test(name)) return "ms";
  if (/^sec(?:ond)?s?$/.test(name)) return "s";
  if (name === "beatsperminute" || name === "beats/minute") return "bpm";
  return name.replace(/^(mm|cm|ms|s)s$/, "$1");
}

export function rangeInUnit(
  key: string,
  range: string | null,
  printedUnit: string | null,
  unit: string | null,
  value?: number | null,
) {
  if (!range) return range;
  const entry = catalogWithStudiesByKey.get(key);
  const printed = studyUnit(printedUnit ?? "");
  const stored = studyUnit(unit ?? "");
  if (!entry) return printed === stored ? range : null;

  const scales = new Map<string, Scale>([[normaliseUnit(entry.unit), { factor: 1 }]]);
  if (stored && entry.unit === "ms") scales.set("s", { factor: 1000 });
  for (const conversion of entry.conversions)
    scales.set(normaliseUnit(conversion.from), conversion);
  const scaleOf = (word: string) => {
    const name = studyUnit(word);
    return scales.get(name) ?? scales.get(name.replace(/s$/, ""));
  };
  const target = scaleOf(stored);
  const note = /(?<=\S)\s*\([^()\d]*\)\.?\s*$/.exec(range)?.[0] ?? "";
  const text = range.slice(0, range.length - note.length);
  const match = parseRange(text);
  const pair = /^([^()]+)\(([^()]+)\)\.?$/.exec(text.trim());
  if (pair && stored) {
    const [outer, inner] = pair.slice(1).map((part) => {
      const match = parseRange(part);
      if (!match) return undefined;
      const word = match.first ?? match.second;
      if (!word) return undefined;
      const scale = scaleOf(word);
      if (match.second && studyUnit(word) !== studyUnit(match.second)) {
        const other = scaleOf(match.second);
        if (!scale || !other || !sameScale(scale, other)) return undefined;
      }
      return {
        text: part.trim() + note,
        name: studyUnit(word),
        scale,
        bounded: Boolean(match.prefix || match.separator),
      };
    });
    if (!target && outer && inner && outer.name !== inner.name) {
      if (outer.name === stored && outer.bounded) return outer.text;
      if (inner.name === stored && inner.bounded) return inner.text;
    }
    if (target && outer?.scale && inner?.scale && !sameScale(outer.scale, inner.scale)) {
      if (sameScale(outer.scale, target)) return outer.text;
      if (sameScale(inner.scale, target)) return inner.text;
      return null;
    }
  }

  const first = match?.first ? scaleOf(match.first) : undefined;
  const second = match?.second ? scaleOf(match.second) : undefined;
  const namedScale = first ?? second;
  if (entry.unit === "ms" && match && namedScale) {
    const largest = Math.max(
      match.low * namedScale.factor,
      match.high * (second ?? namedScale).factor,
    );
    if (!plausibleBound(key, entry.unit, largest)) return printed === stored ? range : null;
  }
  if (first && second && !sameScale(first, second)) {
    if (!target || !unit || !match?.separator || match.prefix) return null;
    const low = convertBound(match.low, first, target);
    const high = convertBound(match.high, second, target);
    if (!Number.isFinite(low) || !Number.isFinite(high)) return null;
    if (low === high) return printed === stored ? range : null;
    const separator = /[~\u301c\uff5e]/.test(match.separator) ? "-" : match.separator;
    return [low, separator, high, unit.replace(/\.$/, "")].join(" ") + note;
  }

  let named: Scale | undefined;
  for (const word of text.match(/beats\s+per\s+minute|[a-z\u00b0/]+/gi) ?? []) {
    for (const part of scaleOf(word) ? [word] : word.split("/")) {
      if (studyUnit(part) === "s" && (!match || !target)) continue;
      if (!target && /^(?:milliseconds?|beats\/minute)$/i.test(part)) continue;
      const scale = scaleOf(part);
      if (!scale) continue;
      if (named && !sameScale(named, scale)) return null;
      named = scale;
    }
  }
  if (printed === stored && !target) {
    return !named || (!stored && sameScale(named, { factor: 1 })) ? range : null;
  }
  const source = named ?? scaleOf(printed);
  if (!source || !target || !unit) return null;
  if (match && (match.prefix || match.separator) && !match.first && !match.second) {
    const largest = Math.max(match.low, match.high) * source.factor + (source.offset ?? 0);
    const plausibleValue =
      value === undefined ||
      value === null ||
      plausibleBound(key, entry.unit, value * source.factor + (source.offset ?? 0));
    if (plausibleValue && !plausibleBound(key, entry.unit, largest)) return null;
  }
  if (sameScale(source, target)) return range;

  if (!match || (match.first && !first) || (match.second && !second)) return null;
  let valid = true;
  const converted = text.replace(/\d+(?:\.\d+)?|[a-z\u00b0/]+/gi, (part) => {
    if (scaleOf(part)) return unit.replace(/\.$/, "");
    if (!/^\d/.test(part)) return part;
    const result = convertBound(Number(part), source, target);
    if (!Number.isFinite(result)) valid = false;
    return String(result);
  });
  return valid ? converted.replace(/[~\u301c\uff5e]/, "-") + note : null;
}

function convertBound(value: number, source: Scale, target: Scale) {
  const canonical = value * source.factor + (source.offset ?? 0);
  return Number(((canonical - (target.offset ?? 0)) / target.factor).toPrecision(15));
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
  if (!range) return range;
  let factor = 1;
  const bounds = rangeBody(range)
    .replace(/[\u2212\u2014]/g, "-")
    .replace(/([\da-z.])\s*[~\u301c\uff5e]\s*/i, (part, before: string) =>
      /[<>\u2264\u2265]/.test(range) ? part : before + " - ",
    )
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
          unit: measurement.unit ?? undefined,
          doubtfulRange: doubtfulRange(measurement.value, measurement.printedRange),
        },
      ];
    }),
  );
}
