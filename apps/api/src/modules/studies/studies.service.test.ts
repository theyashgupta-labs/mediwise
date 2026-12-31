import { expect, test, vi } from "vitest";
import { stepUsage } from "../extraction/index.js";
import {
  doubtfulStudyRange,
  outsidePrintedRange,
  rangeInUnit,
  readStudies,
  shownRange,
  sizeInUnit,
  type StudyPage,
  studyRangeFields,
  studyRequest,
} from "./studies.service.js";

const edge = vi.hoisted(() => ({ create: vi.fn() }));
vi.mock("../spend/spend.repo.js", () => ({
  insertLostUsage: vi.fn(),
  deleteUsageEstimate: vi.fn(),
}));
vi.mock("../../lib/anthropic.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../lib/anthropic.js")>()),
  anthropic: { messages: { create: edge.create } },
}));

test("two missing study calls return no studies or patient details after one retry", async () => {
  edge.create
    .mockReset()
    .mockResolvedValue({ content: [], usage: { input_tokens: 10, output_tokens: 0 } });

  const result = await readStudies(
    [
      { page: { text: "Scan report" }, pageClass: "imaging_report", pageIndex: 0 },
      { page: { text: "ECG report" }, pageClass: "ecg_printout", pageIndex: 1 },
    ],
    stepUsage("stub"),
  );

  expect(result).toStrictEqual({
    studies: [],
    ageYears: undefined,
    labName: undefined,
    uncheckedStudyPages: 2,
  });
  expect(edge.create).toHaveBeenCalledTimes(2);
  const retry = edge.create.mock.calls[1]![0] as { messages: { content: { text: string }[] }[] };
  expect(retry.messages[0]?.content.at(-1)?.text).toBe(
    "Record every study on these pages with the record_studies tool.\n\n" +
      "Your previous call failed validation:\nNo record_studies call was made.",
  );
});

test("each study page can contain 30,000 characters including its final line", () => {
  const text = "x".repeat(29_987) + "   \nLast line";
  const pages = [0, 1].map((pageIndex) => ({
    page: { text },
    pageClass: "imaging_report" as const,
    pageIndex,
  }));
  const [, , blocks] = studyRequest(pages, stepUsage("stub"));

  for (const index of [0, 1]) {
    expect(blocks[index]).toMatchObject({ type: "text", text: expect.stringContaining(text) });
  }
});

test("only oversized study pages lose extra spaces between columns", () => {
  const lines = "A B  C   D    E\tF\n";
  const pages = [lines, lines.repeat(2000)].map((text, pageIndex) => ({
    page: { text },
    pageClass: "imaging_report" as const,
    pageIndex,
  }));
  const [, , blocks] = studyRequest(pages, stepUsage("stub"));

  expect(blocks[0]).toMatchObject({ text: expect.stringContaining(lines) });
  expect(blocks[1]).toMatchObject({
    text: expect.stringContaining("A B  C  D  E\tF\n".repeat(2000)),
  });
});

test("an empty study read on retry leaves the page unchecked", async () => {
  const usage = { input_tokens: 10, output_tokens: 5 };
  edge.create
    .mockReset()
    .mockResolvedValueOnce({ content: [], usage })
    .mockResolvedValueOnce({
      content: [{ type: "tool_use", name: "record_studies", input: { studies: [] } }],
      usage,
    });
  const result = await readStudies(
    [{ page: { text: "Scan report" }, pageClass: "imaging_report", pageIndex: 0 }],
    stepUsage("stub"),
  );
  expect(result).toMatchObject({ studies: [], uncheckedStudyPages: 1 });
  expect(edge.create).toHaveBeenCalledTimes(2);
});

const scan = {
  page: 1,
  kind: "xray",
  bodyRegion: "Chest",
  performedAt: "2025-03-14",
  signedBy: null,
  findings: null,
  impression: null,
  familyHistory: null,
  measurements: [],
};

function readScans(studies: object[], classes: StudyPage["pageClass"][] = ["imaging_report"]) {
  edge.create.mockReset().mockResolvedValue({
    content: [{ type: "tool_use", name: "record_studies", input: { studies } }],
    usage: { input_tokens: 10, output_tokens: 5 },
  });
  return readStudies(
    classes.map((pageClass, index) => ({
      page: { text: "Study report" },
      pageClass,
      pageIndex: index + 3,
    })),
    stepUsage("stub"),
  );
}

test("a study with blank values stays in the report with its page unchecked", async () => {
  const result = await readScans([
    {
      ...scan,
      findings: " ",
      impression: "Impression:",
      measurements: [["pulse", " ", "bpm", null]],
    },
  ]);
  expect(result).toMatchObject({
    studies: [{ pageIndex: 3, bodyRegion: "Chest" }],
    uncheckedStudyPages: 1,
  });
});

test.each([
  { field: "findings", data: { findings: "Clear lungs" } },
  { field: "impression", data: { impression: "No abnormality" } },
  { field: "result", data: { kind: "pathology", result: "Negative" } },
  { field: "zero", data: { measurements: [["pulse", 0, "bpm", null]] } },
  { field: "text", data: { measurements: [["pulse", "78*", "bpm", null]] } },
])("a study with only $field covers its start page once", async ({ data }) => {
  const study = { ...scan, ...data };
  const result = await readScans([study, study], ["imaging_report", "imaging_report"]);
  expect(result.studies).toHaveLength(2);
  expect(result.uncheckedStudyPages).toBe(1);
});

test("lastPage covers matching pages through the end of the study only", async () => {
  const result = await readScans(
    [{ ...scan, lastPage: 3, findings: "Clear lungs" }],
    ["imaging_report", "imaging_report", "ecg_printout", "imaging_report"],
  );
  expect(result.uncheckedStudyPages).toBe(2);
});

test("an empty study keeps a shared page unchecked in either row order", async () => {
  const xray = { ...scan, findings: "Clear lungs" };
  const empty = { ...scan, kind: "ultrasound" };
  for (const rows of [
    [xray, empty],
    [empty, xray],
  ]) {
    const result = await readScans(rows);
    expect(result.studies).toHaveLength(2);
    expect(result.uncheckedStudyPages).toBe(1);
  }
});

test("an empty study keeps its full range unchecked inside a longer report", async () => {
  const result = await readScans(
    [
      { ...scan, page: 2, lastPage: 3, kind: "ultrasound" },
      { ...scan, lastPage: 3, findings: "Clear lungs" },
    ],
    ["imaging_report", "imaging_report", "imaging_report"],
  );
  expect(result.uncheckedStudyPages).toBe(2);
});

test("an empty study past the end of the file keeps the last page unchecked", async () => {
  const result = await readScans(
    [
      { ...scan, lastPage: 2, findings: "Clear lungs" },
      { ...scan, page: 3, bodyRegion: null, performedAt: null },
    ],
    ["imaging_report", "imaging_report"],
  );
  expect(result.uncheckedStudyPages).toBe(1);
});

test("a null lastPage keeps the study and covers only its start page", async () => {
  const result = await readScans(
    [{ ...scan, lastPage: null, findings: "Clear lungs" }],
    ["imaging_report", "imaging_report"],
  );
  expect(result).toMatchObject({
    studies: [{ findingsText: "Clear lungs" }],
    uncheckedStudyPages: 1,
  });
  expect(edge.create).toHaveBeenCalledTimes(1);
});

test("a printed page 3 covers the only page of a single-page file", async () => {
  const study = { ...scan, page: 3, findings: "Clear lungs" };
  expect(await readScans([study])).toMatchObject({
    studies: [{ pageIndex: 3 }],
    uncheckedStudyPages: 0,
  });
  const longer = await readScans([study], ["imaging_report", "imaging_report"]);
  expect(longer).toMatchObject({ studies: [{ pageIndex: 4 }], uncheckedStudyPages: 2 });
});

test("the study tool accepts an omitted or null lastPage", async () => {
  await readScans([]);
  expect(edge.create.mock.calls[0]![0]).toMatchObject({
    system: expect.arrayContaining([
      expect.objectContaining({ text: expect.stringContaining("lastPage") }),
    ]),
    tools: [
      {
        input_schema: {
          properties: {
            studies: {
              items: {
                properties: { lastPage: { anyOf: [{ type: "integer" }, { type: "null" }] } },
                required: expect.not.arrayContaining(["lastPage"]),
              },
            },
          },
        },
      },
    ],
  });
});

test.each([
  ["spleen_length", "130 x 50", 13, "13 x 5"],
  ["liver_length", "123\u00d745", 12.3, "12.3 x 4.5"],
  ["right_kidney_length", "13 * 5.2", 130, "130 x 52"],
  ["left_kidney_length", "13X5", 130, "130 x 50"],
  ["spleen_length", "13 \u00d7 5", 13, "13 \u00d7 5"],
  ["spleen_length", "130 x 50", 14, "130 x 50"],
  ["spleen_length", "130 x 50 x 30", 13, "130 x 50 x 30"],
  ["spleen_length", "130 x 50", null, "130 x 50"],
  ["spleen_length", null, 13, null],
  ["unknown", "130 x 50", 13, "130 x 50"],
] as const)(
  "sizeInUnit keeps %s size %s consistent with %s on repeat reads",
  (key, text, value, expected) => {
    const result = sizeInUnit(key, text, value);
    expect(result).toBe(expected);
    expect(sizeInUnit(key, result, value)).toBe(expected);
  },
);

test.each([
  ["spleen_length", "80-120", "mm", "cm", "8-12"],
  ["spleen_length", "39.6", "mm", "cm", "3.96"],
  ["qtc_interval", "< 450 ms", "s", "s", "< 0.45 s"],
  ["qtc_interval", "0.35 - 0.45 s", "ms", "ms", "350 - 450 ms"],
  ["qtc_interval", "< 0,45 s", "ms", "ms", "< 450 ms"],
  ["pr_interval", "PR: 0.12 - 0.20 s", "ms", "ms", "120 - 200 ms"],
  ["pr_interval", "PR interval: 0,12-0,20 sec", "ms", "ms", "120 - 200 ms"],
  ["qtc_interval", "< 0.45 s (25 mm/s)", "ms", "ms", "< 450 ms (25 mm/s)"],
  ["qtc_interval", "< 0.45 s (25mm/s)", "ms", "ms", "< 450 ms (25mm/s)"],
  ["qtc_interval", "QTc: 0,4-0,455 s (50 mm/sec)", "ms", "ms", "400 - 455 ms (50 mm/sec)"],
  ["qt_interval", "< 0.45 sec", "ms", "ms", "< 450 ms"],
  ["rr_interval", "< 1 second", "ms", "ms", "< 1000 ms"],
  ["qtc_interval", "< 0.45 seconds", null, null, "< 0.45 seconds"],
  ["qtc_interval", "350 ms - 0.45 s", null, null, "350 ms - 0.45 s"],
  ["qtc_interval", "350-450 ms (Bazett's)", "ms", "ms", "350-450 ms (Bazett's)"],
  ["qtc_interval", "< 450 ms (RR 1 s)", "ms", "ms", "< 450 ms (RR 1 s)"],
  ["qtc_interval", "0.35 - 0.45 s (Bazett)", "ms", "ms", "350 - 450 ms (Bazett)"],
  ["pr_interval", "Normal: 0.12-0.20 sec (adult)", "ms", "ms", "120 - 200 ms (adult)"],
  ["qtc_interval", "< 0.45 ms", "ms", "s", null],
  ["qtc_interval", "350-450 ms", "milliseconds", "milliseconds", "350-450 ms"],
  ["qt_interval", "< 1 s", "seconds", "seconds", "< 1 s"],
  ["qt_interval", "< 1 s", "sec", "sec", "< 1 s"],
  ["heart_rate", "60-100 bpm", "beats/minute", "beats/minute", "60-100 bpm"],
  ["heart_rate", "60 bpm - 100 beats", "bpm", "bpm", "60 bpm - 100 beats"],
  ["heart_rate", "60-100 beats/minute", "b/min", "b/min", "60-100 beats/minute"],
  ["qtc_interval", "< 450 milliseconds", "ticks", "ticks", "< 450 milliseconds"],
  ["qtc_interval", "350 ms - 0.45 sec", "ms", "ms", "350 - 450 ms"],
  ["qtc_interval", "350 ms~0.45 s", "ms", "ms", "350 - 450 ms"],
  ["qtc_interval", "0.35 s - 450 ms", "s", "s", "0.35 - 0.45 s"],
  ["qtc_interval", "350 ms - 450 ms", "ms", "ms", "350 ms - 450 ms"],
  ["sokolow_lyon", "< 35 mm (3.5 mV)", "mm", "mm", "< 35 mm"],
  ["sokolow_lyon", "< 3.5 mV (35 mm)", "mm", "mm", null],
  ["sokolow_lyon", "< 3.5 mV (35 mm)", "mV", "mV", "< 3.5 mV (35 mm)"],
  ["sokolow_lyon", "3.5 mV (< 35 mm)", "mm", "mm", "< 35 mm"],
  ["qtc_interval", "0.35-0.45", "s", "s", "0.35-0.45"],
  ["qtc_interval", "0.35-0.45", null, null, "0.35-0.45"],
  ["pr_interval", "< 10", "ms", "ms", "< 10"],
  ["rr_interval", "< 5000", "ms", "ms", "< 5000"],
  ["sokolow_lyon", "< 10", "mV", "mV", "< 10"],
  ["right_kidney_length", "30-38", "mm", "mm", "30-38"],
  ["spleen_length", "2.5-3.8", "cm", "cm", "2.5-3.8"],
  ["cbd_diameter", "<1.2", "mm", "mm", "<1.2"],
  ["left_kidney_length", "4-40", "cm", "mm", "40-400"],
  ["liver_length", "4-40", "cm", "cm", "4-40"],
  ["cbd_diameter", "<7", "mm", "mm", "<7"],
  ["cbd_diameter", "< 0.15", "cm", "mm", "< 1.5"],
  ["sokolow_lyon", "< 3.5 mV", "mm", "mm", null],
  ["sokolow_lyon", "10 mm - 3.5 mV", "mV", "mV", "10 mm - 3.5 mV"],
  ["spleen_length", "9-12 cm", "in", "in", null],
  ["spleen_length", "9-12", "in", "in", "9-12"],
  ["spleen_length", "9-12 cm", "mm.", "mm.", "90-120 mm"],
  ["spleen_length", "90-120 mm", "mm.", "mm.", "90-120 mm"],
  ["right_kidney_length", "9-12 cm", "cm.", "cm.", "9-12 cm"],
  ["qtc_interval", "350-450 ms", "msec", "msec", "350-450 ms"],
  ["qtc_interval", "< 450 ms", null, null, "< 450 ms"],
  ["heart_rate", "60-100 bpm", "beats per minute", "beats per minute", "60-100 bpm"],
  ["liver_length", "up to 16 cm", null, null, "up to 16 cm"],
  ["spleen_length", "9-12 cm", "cm.", "cm.", "9-12 cm"],
  ["spleen_length", "90-120 mm", "cm.", "cm.", "9-12 cm"],
  ["spleen_length", "9-12 cm (90-120 mm).", "mm", "cm", "9-12 cm"],
  ["spleen_length", "9-12 cm (90-120 mm)", "mm", "cm", "9-12 cm"],
  ["spleen_length", "90-120 mm (9-12 cm)", "cm", "cm", "9-12 cm"],
  ["right_kidney_length", "9-12 cm (90-120 mm)", "cm", "mm", "90-120 mm"],
  ["sokolow_lyon", "35 mm (3.5 cm)", "mm", "mm", "35 mm (3.5 cm)"],
  ["right_kidney_length", "90-120 mm (9-12 cm)", "mm", "mm", "90-120 mm"],
  ["spleen_length", "9-12 cm / 90-120 mm", "mm", "cm", null],
  ["spleen_length", "(< 120 mm)", "mm", "cm", "(< 12 cm)"],
  ["spleen_length", "Normal (< 120 mm.)", "mm", "cm", "Normal (< 12 cm.)"],
  ["spleen_length", "Normal: 90-120 mm.", "mm", "cm", "Normal: 9-12 cm."],
  ["spleen_length", "N 90-120", "mm", "cm", "N 9-12"],
  ["spleen_length", "N: (90-120 mm).", "cm", "cm", "N: (9-12 cm)."],
  ["spleen_length", "Normal range 90-120 mm", "mm", "cm", "Normal range 9-12 cm"],
  ["spleen_length", "(Normal size: <120mm)", "mm", "cm", "(Normal size: <12cm)"],
  ["spleen_length", "Normal: 90-120 mm for adults.", "mm", "cm", null],
  ["spleen_length", "Normal: 90-120 mm..", "mm", "cm", null],
  ["spleen_length", "(90-120 mm", "mm", "cm", null],
  ["spleen_length", "90mm \u2013 125.5mm", "mm", "cm", "9cm \u2013 12.55cm"],
  ["spleen_length", "90 to 120 mms", "cm", "cm", "9 to 12 cm"],
  ["spleen_length", "< 12 cm", "mm", "cm", "< 12 cm"],
  ["spleen_length", "up to 120 mm", "cm", "cm", "up to 12 cm"],
  ["spleen_length", "upto 123 MM", null, "cm", "upto 12.3 cm"],
  ["spleen_length", "less than 121", "mm", "cm", "less than 12.1"],
  ["spleen_length", "below 0.3 mm", "mm", "cm", "below 0.03 cm"],
  ["spleen_length", "more than 80", "mm", "cm", "more than 8"],
  ["spleen_length", "above 100mm", "mm", "cm", "above 10cm"],
  ["spleen_length", "\u2264 120", "mm", "cm", "\u2264 12"],
  ["spleen_length", "\u226590", "mm", "cm", "\u22659"],
  ["right_kidney_length", "<= 12.55 cm", "cm", "mm", "<= 125.5 mm"],
  ["left_kidney_length", ">= 9 cm", "mm", "mm", ">= 90 mm"],
  ["liver_length", "> 100 mm", "mm", "cm", "> 10 cm"],
  ["liver_length", "90 mm to 12 cm", "mm", "cm", "9 to 12 cm"],
  ["liver_length", "90~120 mm", "mm", "cm", "9 - 12 cm"],
  ["liver_length", "90mm/12cm", "cm", "cm", null],
  ["liver_length", "120 - 90", "mm", "cm", "12 - 9"],
  ["liver_length", "below 120 mm for adults", "cm", "cm", null],
  ["liver_length", "80-120 (age 40)", "mm", "cm", null],
  ["liver_length", "80-120 inches", "mm", "cm", null],
  ["liver_length", "80-120 mm", "mm", null, null],
  ["liver_length", "10-15 for adults", "CM", "cm", "10-15 for adults"],
  ["liver_length", "10-15", null, null, "10-15"],
  ["liver_length", null, "mm", "cm", null],
  ["p_axis", "10 deg to 60 degrees", "deg", "\u00b0", "10 deg to 60 degrees"],
  ["heart_rate", "60-100", "beats/min", "bpm", "60-100"],
] as const)(
  "rangeInUnit displays %s range %s printed in %s beside %s",
  (key, range, from, unit, expected) => {
    expect(rangeInUnit(key, range, from, unit)).toBe(expected);
  },
);

test.each([
  ["qtc_interval", "< 450 (25 mm/s)", "ms", "< 450 (25 mm/s)"],
  ["qtc_interval", "< 450 (RR 1 s)", "ms", "< 450 (RR 1 s)"],
  ["qtc_interval", "< 450 sec", "ms", "< 450 sec"],
  ["qtc_interval", "450 ms ~ 0.45 s", "ms", "450 ms ~ 0.45 s"],
  ["qtc_interval", "QT: 0.35-0.45 s", "ms", "QT: 0.35-0.45 s"],
  ["qtc_interval", "< 0.45 (25 mm/s)", "ms", "< 0.45 (25 mm/s)"],
  ["qtc_interval", "< 0,45", "ms", "< 0,45"],
  ["qtc_interval", "900 - 1,200 ms", "ms", "900 - 1,200 ms"],
  ["qtc_interval", "< 1,200 s", "ms", "< 1,200 s"],
  ["qtc_interval", "< 0,4500 s", "ms", "< 0,4500 s"],
  ["right_kidney_length", "10-20 (cm)", "mm", null],
  ["spleen_length", "< 2 (mm)", "cm", null],
  ["spleen_length", "90-120 (mm)", "cm", null],
  ["qtc_interval", "0.35-0.45 (s)", "ms", "0.35-0.45 (s)"],
  ["pr_interval", "0.12-0.20 (sec)", "ms", "0.12-0.20 (sec)"],
  ["qtc_interval", "< 0.45 s (450 ms)", "ms", "< 0.45 s (450 ms)"],
  ["qtc_interval", "450 ms (0.35 - 0.45 s)", "ms", "450 ms (0.35 - 0.45 s)"],
  ["pr_interval", "PR: 120-200 milliseconds", "s", "PR: 120-200 milliseconds"],
  ["qtc_interval", "< 450 milliseconds for men", "s", "< 450 milliseconds for men"],
  ["right_kidney_length", "< 1.3 cm (13 mm)", "mm", "13 mm"],
  ["qtc_interval", "< 0.45 s", null, "< 0.45 s"],
  ["qtc_interval", "< 0.45", "ms", "< 0.45"],
  ["sokolow_lyon", "< 35", "mV", "< 35"],
  [null, "12 ~ 4.7 in", null, "12 ~ 4.7 in"],
  [null, "12 cm ~ 4.7 in", null, "12 cm ~ 4.7 in"],
  [null, "up to 12 cm ~ 4.7 in", null, "up to 12 cm ~ 4.7 in"],
  [null, "< 12 cm ~ 4.7 in", null, "< 12 cm ~ 4.7 in"],
] as const)(
  "a range the strict step cannot read is shown as main shows it",
  (key, range, unit, expected) => {
    expect(key ? rangeInUnit(key, range, unit, unit, null) : shownRange(range)).toBe(expected);
  },
);

test.each([
  ["sokolow_lyon", 38, "mV", "< 35", "< 35"],
  ["qtc_interval", 0.48, "ms", "< 0.45", "< 0.45"],
  ["spleen_length", 13, "mm", "< 12", "< 12"],
  ["spleen_length", 130, "mm", "< 12", null],
  ["qtc_interval", 410, "ms", "0.35 - 0.45", null],
  ["qtc_interval", 0.41, "s", "350-450", null],
  ["qtc_interval", 410, "ms", "0.35-0.45 (Bazett)", null],
  ["sokolow_lyon", 3, "mV", "< 35", null],
  ["right_kidney_length", 105, "mm", "9-12", null],
  ["spleen_length", 10, "cm", "80-120", null],
  ["portal_vein_diameter", 10, "mm", "< 31", null],
  ["cbd_diameter", 5, "mm", "< 0.6", null],
  ["portal_vein_diameter", 11, "mm", "< 1,3", null],
  ["cbd_diameter", 6, "mm", "< 1,3", null],
  ["portal_vein_diameter", 1.4, "mm", "< 1,3", "< 1,3"],
  ["portal_vein_diameter", 11, "mm", "< 1,3 mm", "< 1,3 mm"],
  ["portal_vein_diameter", 11, "mm", "< 1.3", null],
  ["portal_vein_diameter", 1.4, "mm", "< 1.3", "< 1.3"],
  ["portal_vein_diameter", 11, "mm", "0.7-1.3", null],
  ["portal_vein_diameter", 11, "mm", "less than 1.3", null],
  ["portal_vein_diameter", 11, "mm", "below 1.3", null],
  ["portal_vein_diameter", 11, "mm", "0.7~1.3", null],
  ["portal_vein_diameter", 1.1, "mm", "less than 1.3", "less than 1.3"],
  ["portal_vein_diameter", 1.1, "mm", "below 1.3", "below 1.3"],
  ["portal_vein_diameter", 1.1, "mm", "0.7~1.3", "0.7~1.3"],
  ["portal_vein_diameter", 1.1, "mm", "< 1.3", "< 1.3"],
  ["portal_vein_diameter", 15, "mm", "< 13", "< 13"],
  ["portal_vein_diameter", null, "mm", "< 1.3", "< 1.3"],
  ["portal_vein_diameter", 11, null, "< 1.3", "< 1.3"],
  ["cbd_diameter", 12, "mm", "< 6", "< 6"],
  ["cbd_diameter", 5, "mm", "< 3", "< 3"],
  ["cbd_diameter", 5, "mm", "< 2", "< 2"],
  ["cbd_diameter", 1.2, "mm", "< 0.7", null],
  ["cbd_diameter", 11, "mm", "< 1.3", null],
] as const)(
  "%s checks the printed value %s %s before hiding %s",
  (key, value, unit, range, expected) => {
    expect(rangeInUnit(key, range, unit, unit, value)).toBe(expected);
  },
);

test("implausible milliseconds count as outside and keep their printed unit", () => {
  const measurement = {
    key: "qtc_interval",
    value: 0.48,
    unit: "msec",
    printedRange: "< 0.45 s",
    valueText: null,
  };
  expect(studyRangeFields(measurement)).toEqual({
    unit: "msec",
    outsidePrintedRange: true,
    doubtfulRange: true,
  });
});

test.each([
  ["liver_length", "cm", 15.5, 13, "10 cm - 15 cm"],
  ["liver_length", "cm", 15.5, 13, "10~15 cm"],
  ["liver_length", "cm", 15.5, 13, "less than 15 cm"],
  ["liver_length", "cm", 15.5, 13, "below 15 cm"],
  ["liver_length", "cm", 13, 15.5, "above 15 cm"],
  ["qtc_interval", "ms", 445, 400, "350 ms - 440 ms"],
  ["qtc_interval", "ms", 445, 400, "below 440 ms"],
  ["qtc_interval", "ms", 445, 400, "350-440 ms (0.35-0.44 s)"],
  ["pulse", "bpm", 75, 65, "60~70"],
  ["pulse", "bpm", 95, 65, "60\u201070"],
  ["pulse", "bpm", 75, 65, "60\u201170"],
  ["pulse", "bpm", 75, 65, "60\u201270"],
  ["pulse", "bpm", 75, 65, "60\u221270"],
  ["pulse", "bpm", 75, 65, "60\u201470"],
  ["pulse", "bpm", 95, 75, "60 beats per minute - 90 beats per minute"],
  ["pulse", "bpm", 95, 75, "less than 90 beats per minute"],
  ["pulse", "bpm", 95, 75, "60 beats/minute - 90 beats/minute"],
  ["systolic_bp", "mmHg", 88, 110, "90 mmHg - 120 mmHg"],
  ["systolic_bp", "mmHg", 88, 110, "90 mm Hg - 120 mm Hg"],
  ["systolic_bp", "mmHg", 88, 110, "90~120 mm Hg"],
  ["systolic_bp", "mmHg", 88, 110, "above 90 mm Hg"],
  ["bmi", "kg/m2", 24, 21, "18.5 kg/m2 - 22.9 kg/m2"],
  ["bmi", "kg/m2", 24, 21, "18.5~22.9 kg/m²"],
  ["bmi", "kg/m2", 24, 21, "less than 23 kg/m2"],
  ["liver_length", "mm", 155, 130, "10,5-15,0 cm"],
  ["liver_length", "cm", 15.5, 13, "10,5-15,125"],
  ["qtc_interval", "ms", 1250, 1100, "900-1,200"],
] as const)("%s in %s compares %s and %s with %s", (key, unit, outside, inside, printedRange) => {
  const row = { key, unit, printedRange, valueText: null };
  expect(outsidePrintedRange({ ...row, value: outside })).toBe(true);
  expect(outsidePrintedRange({ ...row, value: inside })).toBe(false);
});

test.each([
  ["pulse", 75, "bpm", "100-60", false],
  ["pulse", 75, "bpm", "70", false],
  ["qtc_interval", 400, "ms", "0,35-0,44", false],
  ["liver_length", 130, "mm", "10,5-15,5", false],
  ["liver_length", 13, "cm", "100-120 mm", true],
  ["liver_length", 13, "cm", "130-150 mm", false],
  ["liver_length", 13, "cm", "100-130 mm", false],
  ["liver_length", 13, "cm", "90-120", false],
  ["qtc_interval", 400, "ms", "440-520 (50 mm/s)", true],
  ["qtc_interval", 400, "ms", "350-450 or 460-500", false],
  ["qtc_interval", null, "ms", "440-520", false],
] as const)(
  "%s compares %s %s only with clean bounds in %s",
  (key, value, unit, printedRange, expected) => {
    expect(outsidePrintedRange({ key, value, unit, printedRange, valueText: null })).toBe(expected);
  },
);

test.each([
  ["qtc_interval", null, "ms", null, false],
  ["qtc_interval", null, "ms", "< 0.45 s", false],
  ["qtc_interval", 410, "ms", "0.35 - 0.45 s", false],
  ["qtc_interval", 480, "ms", "0.35 - 0.45 s", true],
  ["qtc_interval", 410, "ms", "0.35 - 0.45", true],
  ["qtc_interval", 0.48, "ms", "< 0.45 s", true],
  ["pr_interval", 90, "ms", "> 0.12 s", true],
  ["qtc_interval", 0.4, "ms", "0.35-0.45 (25 mm/s)", true],
  ["qtc_interval", 400, "ms", "350-450 (25 mm/s)", false],
  ["qtc_interval", 400, "ms", "0.35-0.45 s (50 mm/s)", false],
  ["pr_interval", 100, "s", "> 120 ms", true],
  ["qtc_interval", 0.41, "s", "350-450 ms", false],
  ["portal_vein_diameter", 11, "mm", "< 1.3 cm", true],
] as const)(
  "%s checks %s %s against %s for verdict doubt",
  (key, value, unit, printedRange, expected) => {
    expect(doubtfulStudyRange({ key, value, unit, printedRange, valueText: null })).toBe(expected);
  },
);

test.each([
  ["120 - 90", null],
  ["120 mm~90", null],
  ["12 cm ~ 4.7", null],
  ["120~90 deg", null],
  ["120~90 degrees", null],
  ["0.45~0.35 sec", null],
  ["< 13 mm ~ 1.3", null],
  ["< 450 ms ~ 0.45", null],
  ["< 12 cm ~ 9", null],
  ["< 450 ~ 350 msec", null],
  ["< 120 degrees ~ 90", null],
  ["< 100 ~ 60 bpm", null],
  ["< 100~60 /min", null],
  ["< 100~60 beats/min", null],
  ["< 60 bpm ~ 100", "< 60 bpm ~ 100"],
  ["120~90\u00b0", null],
  ["< 120~90", null],
  ["< 120~90 mm", null],
  ["< 120~90 deg", null],
  ["< 90~120 mm", "< 90~120 mm"],
  ["< 90~120 deg", "< 90~120 deg"],
  ["< 35 ~ 3.5 mV", "< 35 ~ 3.5 mV"],
  ["< 450 ~ 0.45 s", "< 450 ~ 0.45 s"],
  ["< 455 ms ~ 0.45 s", "< 455 ms ~ 0.45 s"],
  ["< 90~120", "< 90~120"],
  ["90~120 deg", "90~120 deg"],
  ["90 mm~120", "90 mm~120"],
  ["120~90", null],
  ["120~90 mm", null],
  ["120mm~90mm", null],
  ["120\u301c90", null],
  ["120\uff5e90", null],
  ["90~120", "90~120"],
  ["~90", "~90"],
  ["~120-90", null],
  ["350 milliseconds - 0.45 seconds", null],
  ["\u221230 to 10", "\u221230 to 10"],
  ["\u201330 to 10", "\u201330 to 10"],
  ["90 mm - 12 cm", "90 mm - 12 cm"],
  ["120 mm - 9 cm", null],
  ["12 cm - 90 mm", null],
  ["450 msec - 350 ms", null],
  ["12 cm - 9 cms", null],
  ["100 bpm - 60 beats/min", null],
  ["90 degrees to 30 deg", null],
  ["120 mm - 90 for adults", null],
  ["900 ms - 1,200 ms", "900 ms - 1,200 ms"],
  ["0.45 s - 350 ms", null],
  ["90 mm - 12 cms", "90 mm - 12 cms"],
  ["350 ms - 0.45 s", "350 ms - 0.45 s"],
  ["90 deg to -30 deg", null],
  ["120 mm. - 90 mm", null],
  ["120\u201490", null],
  ["120 mm - 90", null],
  ["120mm - 90mm", null],
  ["120 mm to 90 mm", null],
  ["12 cm - 9 cm", null],
  ["Normal: (12.5 cm \u2013 9.5 cm).", null],
  ["90mm - 120mm", "90mm - 120mm"],
  ["90 mm to 120 mm", "90 mm to 120 mm"],
  ["9 cm - 12 cm", "9 cm - 12 cm"],
  ["12.5 \u2013 10.1", null],
  ["12 to 9", null],
  ["90 - 120", "90 - 120"],
  ["10-10", "10-10"],
  ["< 12 cm", "< 12 cm"],
  ["see notes", "see notes"],
  [null, null],
])("shownRange hides %s only when its two bounds are reversed", (range, expected) => {
  expect(shownRange(range)).toBe(expected);
});

test.each([
  ["regression", "diastolic_bp", "mmHg", 78, "< 130/75", true],
  ["control", "diastolic_bp", "mmHg", 70, "< 130/75", false],
  ["regression", "diastolic_bp", "mmHg", 78, "≤ 130 / 75 mm Hg", true],
  ["control", "diastolic_bp", "mmHg", 70, "≤ 130 / 75 mm Hg", false],
  ["control", "systolic_bp", "mmHg", 135, "< 130/75", true],
  ["control", "systolic_bp", "mmHg", 115, "< 130/75", false],
  ["regression", "systolic_bp", "mmHg", 130, "< 130/75 mmHg", true],
  ["control", "systolic_bp", "mmHg", 130, "<= 130/75 mmHg", false],
  ["regression", "diastolic_bp", "mm Hg", 75, "< 130/75 mm Hg", true],
  ["control", "diastolic_bp", "mm Hg", 75, "<= 130/75 mm Hg", false],
  ["control", "diastolic_bp", "mmHg", 78, "< 75/130", true],
  ["control", "diastolic_bp", "mmHg", 74, "< 75/130", false],
  ["control", "systolic_bp", "mmHg", 135, "90/60 - 130/80", false],
  ["control", "diastolic_bp", "mmHg", 85, "90/60 - 130/80", false],
  ["control", "diastolic_bp", "kPa", 78, "< 130/75", false],
  ["control", "diastolic_bp", "mmHg", 78, "< 130/75 kPa", false],
  ["regression", "liver_length", "mm", 155, "<= 15 cm (150 mm)", true],
  ["control", "liver_length", "mm", 145, "<= 15 cm (150 mm)", false],
  ["control", "liver_length", "cm", 15.5, "<= 15 cm (150 mm)", true],
  ["control", "liver_length", "cm", 14.5, "<= 15 cm (150 mm)", false],
  ["control", "liver_length", "mm", 155, "<= 150 mm (15 cm)", true],
  ["control", "liver_length", "mm", 145, "<= 150 mm (15 cm)", false],
  ["regression", "liver_length", "cm", 15.5, "<= 150 mm (15 cm)", true],
  ["control", "liver_length", "cm", 14.5, "<= 150 mm (15 cm)", false],
  ["control", "liver_length", "mm", 145, "<= 15 cm (140 mm)", false],
  ["control", "liver_length", "mm", 151, "<= 15 cm (150.000000000000001 mm)", false],
  ["control", "liver_length", "cm", 14.5, "<= 15 cm (140 mm)", false],
  ["regression", "right_kidney_length", "mm", 135, "< 13 cm (130 mm)", true],
  ["control", "right_kidney_length", "mm", 125, "< 13 cm (130 mm)", false],
  ["regression", "right_kidney_length", "mm", 130, "< 13 cm (130 mm)", true],
  ["control", "liver_length", "mm", 150, "<= 15 cm (150 mm)", false],
  ["regression", "liver_length", "cm", 10.91, "≤ 109 mm (10.9 cm).", true],
  ["control", "liver_length", "cm", 10.9, "≤ 109 mm (10.9 cm).", false],
  ["regression", "right_kidney_length", "mm", 100.71, "≤ 10.07 cm (100.7 mm).", true],
  ["control", "right_kidney_length", "mm", 100.7, "≤ 10.07 cm (100.7 mm).", false],
  ["regression", "pulse", "bpm", 78, "60 beats per min - 70 beats per min", true],
  ["control", "pulse", "bpm", 65, "60 beats per min - 70 beats per min", false],
  ["regression", "heart_rate", "beats/min", 78, "60~70 beats per min", true],
  ["control", "heart_rate", "beats/min", 65, "60~70 beats per min", false],
  ["regression", "pulse", "/min", 78, "60~70 beats per min", true],
  ["control", "pulse", "bpm", 78, "60~70 beats per minute", true],
  ["control", "pulse", "bpm", 78, "60~70 bpm", true],
  ["control", "pulse", "/min", 78, "60~70 /min", true],
  ["control", "pulse", "ms", 78, "60~70 beats per min", false],
  ["regression", "bmi", "kg/m²", 24, "18.5 kg/m^2 - 22.9 kg/m^2", true],
  ["control", "bmi", "kg/m²", 21, "18.5 kg/m^2 - 22.9 kg/m^2", false],
  ["regression", "bmi", "kg/m^2", 24, "18.5~22.9 kg/m^2", true],
  ["control", "bmi", "kg/m^2", 21, "18.5~22.9 kg/m^2", false],
  ["control", "bmi", "kg/m2", 24, "18.5 kg/m2 - 22.9 kg/m2", true],
  ["control", "bmi", "kg/m²", 24, "18.5~22.9 kg/m²", true],
] as const)("%s: %s in %s checks %s against %s", (_, key, unit, value, printedRange, expected) => {
  expect(outsidePrintedRange({ key, unit, value, printedRange, valueText: null })).toBe(expected);
});

test.each([
  ["regression", "< 100~60 beats per minute", null],
  ["control", "< 60~100 beats per minute", "< 60~100 beats per minute"],
  ["regression", "< 100~60 beats per min", null],
  ["regression", "< 100 beats per minute~60 beats per minute", null],
  ["control", "< 100~60 bpm", null],
  ["control", "< 100~60 /min", null],
] as const)("%s: shownRange checks the order of %s", (_, range, expected) => {
  expect(shownRange(range)).toBe(expected);
});

test.each([
  ["regression", "diastolic_bp", 78, "mm Hg", "< 130/75", true],
  ["control", "diastolic_bp", 70, "mmHg", "≤ 130 / 75 mm Hg", false],
  ["control", "liver_length", 145, "mm", "<= 15 cm (150 mm)", false],
  ["control", "bmi", 21, "kg/m²", "18.5~22.9 kg/m^2", false],
  ["control", "pulse", 65, "beats per minute", "60~70 beats per min", false],
] as const)("%s: %s keeps %s %s cautious with %s", (_, key, value, unit, printedRange, outside) => {
  expect(studyRangeFields({ key, value, unit, printedRange, valueText: null })).toEqual({
    unit,
    outsidePrintedRange: outside,
    doubtfulRange: true,
  });
});

test.each([
  ["diastolic_bp", "mmHg", 78, "< 0130/75"],
  ["diastolic_bp", "mmHg", 78, "< 130/0075"],
  ["liver_length", "mm", 150, "< 0000015 cm (150 mm)"],
  ["liver_length", "mm", 150, "< 15.0000000000000001 cm (150.000000000000001 mm)"],
] as const)("%s in %s at %s uses the prior check for %s", (key, unit, value, printedRange) => {
  expect(outsidePrintedRange({ key, unit, value, printedRange, valueText: null })).toBe(false);
});

test.each([
  [200, true],
  [201, false],
] as const)(
  "the pulse fallback uses its length cap for a range of %s characters",
  (length, expected) => {
    const printedRange = "60~70 beats per min".padEnd(length);
    expect(
      outsidePrintedRange({ key: "pulse", unit: "bpm", value: 78, printedRange, valueText: null }),
    ).toBe(expected);
  },
);

test("a long range keeps its existing outside check", () => {
  const printedRange = "60~70 bpm".padEnd(201);
  expect(
    outsidePrintedRange({ key: "pulse", unit: "bpm", value: 78, printedRange, valueText: null }),
  ).toBe(true);
});

test("shownRange keeps a long reversed pulse range that the prior check displays", () => {
  const range = "< 100~60 beats per min".padEnd(201);
  expect(shownRange(range)).toBe(range);
});
