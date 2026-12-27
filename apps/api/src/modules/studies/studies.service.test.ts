import { expect, test, vi } from "vitest";
import { stepUsage } from "../extraction/index.js";
import { readStudies, studyRequest } from "./studies.service.js";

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
    [{ page: { text: "Scan report" }, pageClass: "imaging_report", pageIndex: 0 }],
    stepUsage("stub"),
  );

  expect(result).toStrictEqual({
    studies: [],
    ageYears: undefined,
    labName: undefined,
    uncheckedStudyPages: 1,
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

test("a valid empty study read on retry leaves no unchecked pages", async () => {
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
  expect(result).toMatchObject({ studies: [], uncheckedStudyPages: 0 });
  expect(edge.create).toHaveBeenCalledTimes(2);
});
