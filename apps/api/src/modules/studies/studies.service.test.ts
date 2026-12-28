import { expect, test, vi } from "vitest";
import { stepUsage } from "../extraction/index.js";
import { readStudies, studyRequest, type StudyPage } from "./studies.service.js";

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
