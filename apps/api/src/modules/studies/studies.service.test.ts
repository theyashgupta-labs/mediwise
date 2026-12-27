import { expect, test, vi } from "vitest";
import { stepUsage } from "../extraction/index.js";
import { readStudies, type StudyPage } from "./studies.service.js";

const edge = vi.hoisted(() => ({ create: vi.fn() }));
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

test("the study tool asks for an optional lastPage", async () => {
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
                properties: { lastPage: { type: "integer" } },
                required: expect.not.arrayContaining(["lastPage"]),
              },
            },
          },
        },
      },
    ],
  });
});
