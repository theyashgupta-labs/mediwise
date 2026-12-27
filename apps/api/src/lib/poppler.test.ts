import { readFile } from "node:fs/promises";
import sharp from "sharp";
import { expect, test } from "vitest";
import {
  compactPageTexts,
  parsePdfPageCount,
  pdfPageCount,
  pdfPageTexts,
  renderPdfHeader,
  renderPdfPage,
} from "./poppler.js";

const twoPages = () => readFile(new URL("../../fixtures/two-pages.pdf", import.meta.url));

test("pdfinfo counts both text and scanned pages", async () => {
  expect(await pdfPageCount(await twoPages())).toBe(2);
});

test("a Pages line from a multiline title cannot lower the parsed page count", () => {
  const stdout = "Title: x\nPages: 1\nTagged:          no\nPages:           2\n";
  expect(parsePdfPageCount(stdout)).toBe(2);
});

test("pdfinfo output without a Pages line throws", () => {
  expect(() => parsePdfPageCount("Title: x\nTagged: no\n")).toThrow(
    "pdfinfo did not return a page count",
  );
});

test("pdfinfo counts both pages of a PDF with a Pages line in its title", async () => {
  const objects = [
    "<</Type/Catalog/Pages 2 0 R>>",
    "<</Type/Pages/Count 2/Kids[3 0 R 4 0 R]/MediaBox[0 0 100 100]/Resources<<>>>>",
    "<</Type/Page/Parent 2 0 R>>",
    "<</Type/Page/Parent 2 0 R>>",
    "<</Title(x\\nPages: 1)>>",
  ];
  let pdf = "%PDF-1.4\n";
  const offsets = objects.map((object, index) => {
    const offset = pdf.length;
    pdf += `${index + 1} 0 obj\n${object}\nendobj\n`;
    return offset;
  });
  const xref = pdf.length;
  pdf += "xref\n0 6\n0000000000 65535 f \n";
  for (const offset of offsets) pdf += `${String(offset).padStart(10, "0")} 00000 n \n`;
  pdf += `trailer\n<</Size 6/Root 1 0 R/Info 5 0 R>>\nstartxref\n${xref}\n%%EOF\n`;

  expect(await pdfPageCount(Buffer.from(pdf))).toBe(2);
});

test("a file rejected by pdfinfo contributes zero pages", async () => {
  expect(await pdfPageCount(Buffer.from("not a PDF"))).toBe(0);
});

test("a page with a text layer returns its text and a page without one returns null", async () => {
  const pages = await pdfPageTexts(await twoPages());

  expect(pages).toHaveLength(2);
  expect(pages?.[0]).toMatch(/Haemoglobin\s+13\.5\s+g\/dL\s+13 - 17/);
  expect(pages?.[1]).toBeNull();
});

test("a file pdftotext cannot read returns undefined", async () => {
  expect(await pdfPageTexts(Buffer.from("%PDF-1.7 damaged"))).toBeUndefined();
});

test("a page renders as a JPEG", async () => {
  const image = await renderPdfPage(await twoPages(), 1);

  expect(image.subarray(0, 3)).toEqual(Buffer.from([0xff, 0xd8, 0xff]));
});

test("the header of page 1 renders as an 800 by 200 JPEG", async () => {
  const image = await renderPdfHeader(await twoPages());

  expect(await sharp(image).metadata()).toMatchObject({ format: "jpeg", width: 800, height: 200 });
});

test("a long line repeated on three pages stays once, and short headings and column spacing survive", () => {
  const header = "Patient Name : Asha Verma   Collected : 10/Mar/2024";
  const pages = [
    `${header}\nUrine Examination\n  Protein        Absent`,
    `${header}\nUrine Examination\n  Glucose        Absent`,
    `${header}\nUrine Examination\n  Ketones        Absent\n\n`,
  ];

  expect(compactPageTexts(pages)).toEqual([
    `${header}\nUrine Examination\n  Protein        Absent`,
    "Urine Examination\n  Glucose        Absent",
    "Urine Examination\n  Ketones        Absent",
  ]);
});
