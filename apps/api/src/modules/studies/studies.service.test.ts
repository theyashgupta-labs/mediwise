import { expect, test, vi } from "vitest";
import { stepUsage } from "../extraction/index.js";
import {
  rangeInUnit,
  readStudies,
  shownRange,
  sizeInUnit,
  type StudyPage,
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
  ["qtc_interval", "< 450 ms", "s", "s", null],
  ["sokolow_lyon", "< 3.5 mV", "mm", "mm", null],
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
  ["liver_length", "90 mm to 12 cm", "mm", "cm", null],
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
  ["120 - 90", null],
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
