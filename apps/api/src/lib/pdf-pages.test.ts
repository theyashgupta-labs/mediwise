import { randomBytes } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { promisify } from "node:util";
import { beforeEach, expect, test, vi } from "vitest";
import { keepPdfPages } from "./pdf-pages.js";
import { pdfPageTexts, renderPdfHeader, renderPdfPage } from "./poppler.js";

const run = vi.hoisted(() => vi.fn());

vi.mock("node:child_process", async () => {
  const { promisify } = await import("node:util");
  return { execFile: Object.assign(vi.fn(), { [promisify.custom]: run }) };
});

const pdf = Buffer.from("%PDF-1.7");
const limit = expect.objectContaining({ timeout: 60_000, killSignal: "SIGKILL" });

beforeEach(() => {
  run.mockReset().mockImplementation(async (command: string, args: string[]) => {
    const out = args.at(-1)!;
    if (command === "pdftoppm") await writeFile(`${out}.jpg`, "image");
    if (command === "pdfunite") await writeFile(out, pdf);
    return { stdout: "scan\f", stderr: "" };
  });
});

const lines = Array.from({ length: 5 }, (_, i) => `Page ${i + 1} ${"1234567890".repeat(10)}`);

function makePdf(sharedImage: boolean) {
  const objects = [
    "<</Type/Catalog/Pages 2 0 R>>",
    `<</Type/Pages/Kids[${lines.map((_, i) => `${3 + i * 2} 0 R`).join(" ")}]/Count ${lines.length}>>`,
  ];
  const image = sharedImage ? `/XObject<</Im ${3 + lines.length * 2} 0 R>>` : "";
  for (const line of lines) {
    const draw = sharedImage ? "q 256 0 0 256 30 30 cm /Im Do Q" : "";
    const stream = `${draw} BT /F1 8 Tf 30 800 Td (${line}) Tj ET`.padEnd(4096);
    objects.push(
      `<</Type/Page/Parent 2 0 R/MediaBox[0 0 595 842]/Resources<</Font<</F1<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>>>${image}>>/Contents ${objects.length + 2} 0 R>>`,
      `<</Length ${stream.length}>>\nstream\n${stream}\nendstream`,
    );
  }
  if (sharedImage) {
    const pixels = randomBytes(256 * 256 * 3);
    objects.push(
      `<</Type/XObject/Subtype/Image/Width 256/Height 256/ColorSpace/DeviceRGB/BitsPerComponent 8/Length ${pixels.length}>>\nstream\n${pixels.toString("latin1")}\nendstream`,
    );
  }
  let data = "%PDF-1.4\n";
  const offsets = objects.map((object, i) => {
    const at = data.length;
    data += `${i + 1} 0 obj\n${object}\nendobj\n`;
    return at;
  });
  const xref = data.length;
  data += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  data += offsets.map((at) => `${String(at).padStart(10, "0")} 00000 n \n`).join("");
  data += `trailer\n<</Size ${objects.length + 1}/Root 1 0 R>>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(data, "latin1");
}

async function usePoppler() {
  const { execFile } =
    await vi.importActual<typeof import("node:child_process")>("node:child_process");
  run.mockImplementation(promisify(execFile));
}

test("dropping the first page keeps a shared image without increasing the PDF size", async () => {
  await usePoppler();
  const input = makePdf(true);
  const output = await keepPdfPages(input, [1, 2, 3, 4]);
  expect(output.length).toBeLessThanOrEqual(input.length);
  expect((await pdfPageTexts(output))?.map((page) => page?.trim())).toEqual(lines.slice(1));
});

test("two ranges take less space than separate pages and omit the middle page", async () => {
  await usePoppler();
  const input = makePdf(true);
  const kept = [0, 1, 3, 4];
  let separateSize = 0;
  for (const index of kept) separateSize += (await keepPdfPages(input, [index])).length;
  const output = await keepPdfPages(input, kept);
  expect(output.length).toBeLessThan(separateSize);
  expect((await pdfPageTexts(output))?.map((page) => page?.trim())).toEqual(
    kept.map((index) => lines[index]),
  );
});

test("a smaller trim without shared resources skips pdftocairo", async () => {
  await usePoppler();
  const input = makePdf(false);
  expect((await keepPdfPages(input, [0, 1])).length).toBeLessThan(input.length);
  expect(run).not.toHaveBeenCalledWith("pdftocairo", expect.any(Array), expect.anything());
});

test("repeated indexes keep each copy of the page", async () => {
  await usePoppler();
  const output = await keepPdfPages(makePdf(true), [1, 1, 1]);
  expect((await pdfPageTexts(output))?.map((page) => page?.trim())).toEqual([
    lines[1],
    lines[1],
    lines[1],
  ]);
});

test.each([
  ["conversion failure", null, "first result"],
  ["changed text", "A\fX\f", "first result"],
  ["moved page break", "AB\f\f", "first result"],
  ["spacing changes", " A\n\fB \f", "small"],
])("trimming selects the correct PDF after %s", async (_, text, expected) => {
  let joinedPath = "";
  run.mockImplementation(async (command: string, args: string[]) => {
    const out = args.at(-1)!;
    if (command === "pdfunite") {
      joinedPath = out;
      await writeFile(out, "first result");
    }
    if (command === "pdftocairo") {
      if (text === null) throw new Error("killed");
      await writeFile(out, "small");
    }
    return { stdout: args.includes(joinedPath) ? "A\fB\f" : text, stderr: "" };
  });
  const output = await keepPdfPages(pdf, [0, 1]);
  expect(output.toString()).toBe(expected);
  expect(run).toHaveBeenCalledWith("pdftocairo", expect.any(Array), limit);
});

test("text extraction kills pdftotext after 60 seconds", async () => {
  expect(await pdfPageTexts(pdf)).toEqual([null]);
  expect(run).toHaveBeenCalledWith("pdftotext", expect.any(Array), limit);
});

test.each(["page", "header"])("rendering a %s kills pdftoppm after 60 seconds", async (part) => {
  const image = part === "page" ? await renderPdfPage(pdf, 0) : await renderPdfHeader(pdf);
  expect(image.toString()).toBe("image");
  expect(run).toHaveBeenCalledWith("pdftoppm", expect.any(Array), limit);
});

test.each(["pdfseparate", "pdfunite"])("trimming a PDF kills %s after 60 seconds", async (tool) => {
  expect(await keepPdfPages(pdf, [0, 2])).toEqual(pdf);
  expect(run).toHaveBeenCalledWith(tool, expect.any(Array), limit);
});
